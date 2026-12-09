import JSZip from 'jszip';
import {load} from 'cheerio';
import {posix as path} from 'node:path';
import type {ChapterStart} from './chapters';

export type Chapter = {title:string, blocks:string[],contentsOnly?:boolean,headings?:{block:number,title:string}[]};
export type Book = {title:string, chapters:Chapter[],format?:'epub'|'txt',navigation?:ChapterStart[]};

export function parseTxt(bytes:Buffer, title:string):Book {
  let text:string;
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { text = new TextDecoder('gb18030').decode(bytes); }
  const chapters:Chapter[] = [];
  let chapter:Chapter = {title:'正文',blocks:[]};
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(第[零〇一二三四五六七八九十百千万两\d]+[章节卷回部篇]|chapter\s+\d+)/i.test(line) && line.length < 80) {
      if (chapter.blocks.length) chapters.push(chapter);
      chapter = {title:line,blocks:[]};
    } else {
      for (let i=0;i<line.length;i+=2000) {
        if (chapter.blocks.length>=240) {
          chapters.push(chapter);
          chapter={title:'续读 · '+(chapters.length+1),blocks:[]};
        }
        chapter.blocks.push(line.slice(i,i+2000));
      }
    }
  }
  if (chapter.blocks.length) chapters.push(chapter);
  if (!chapters.length) throw Error('文件中没有可读正文');
  return {title,chapters,format:'txt'};
}

function resolveTarget(base:string,href:string) {
  if (/^(?:[a-z]+:|\/\/)/i.test(href)) return;
  const [relative,fragment='']=href.split('#');
  try {
    return {file:relative?path.join(path.dirname(base),decodeURIComponent(relative)):base,id:decodeURIComponent(fragment)};
  } catch { return; }
}

export async function parseEpub(bytes:Buffer, fallback:string):Promise<Book> {
  const zip = await JSZip.loadAsync(bytes);
  let budget = 64*1024*1024;
  async function read(name:string) {
    const entry = zip.file(name);
    if (!entry) throw Error('EPUB 缺少资源 '+name);
    const size=(entry as any)._data.uncompressedSize;
    if (size>8*1024*1024 || (budget-=size)<0) throw Error('EPUB 解压内容超过初版容量限制');
    return entry.async('nodebuffer');
  }
  const xml=(data:Buffer)=>load(data.toString('utf8'),{xml:true});
  const container=xml(await read('META-INF/container.xml'));
  const opf=container('rootfile').first().attr('full-path');
  if (!opf) throw Error('EPUB 缺少书籍索引');
  const doc=xml(await read(opf));
  const manifest=new Map(doc('manifest > item').toArray().map(el=>[doc(el).attr('id'),doc(el).attr('href')]));
  const targets=new Map<string,Map<string,string>>();
  const contentsFiles=new Set<string>();
  function addTarget(base:string,href:string,title:string) {
    const dest=resolveTarget(base,href);
    if(!href || !title.trim() || !dest) return;
    if(!targets.has(dest.file)) targets.set(dest.file,new Map());
    const entries=targets.get(dest.file)!;
    if(!entries.has(dest.id)) entries.set(dest.id,title.trim().replace(/\s+/g,' '));
  }
  for(const item of doc('manifest > item').toArray()){
    const entry=doc(item);
    const isNav=entry.attr('properties')?.split(/\s+/).includes('nav');
    if(!isNav && entry.attr('media-type')!=='application/x-dtbncx+xml') continue;
    const navFile=resolveTarget(opf,entry.attr('href')??'')?.file;
    if(!navFile || !zip.file(navFile)) continue;
    const nav=xml(await read(navFile));
    if(isNav){
      const toc=nav('nav').filter((_,n)=>/(?:^|\s)(?:toc|doc-toc)(?:\s|$)/.test([nav(n).attr('epub:type'),nav(n).attr('role')].join(' ')));
      toc.find('a[href]').each((_,a)=>addTarget(navFile,nav(a).attr('href')!,nav(a).text()));
      // A dedicated navigation document may also be included in the spine.
      if(toc.length && !nav('body').find('p,h1,h2,h3').toArray().some(n=>!nav(n).closest('nav').length)) contentsFiles.add(navFile);
    } else {
      nav('navMap navPoint').each((_,point)=>{
        const node=nav(point);
        addTarget(navFile,node.children('content').attr('src')??'',node.children('navLabel').first().text());
      });
    }
  }
  const chapters:Chapter[]=[];
  const navigation:ChapterStart[]=[];
  for (const item of doc('spine > itemref').toArray()) {
    const href=manifest.get(doc(item).attr('idref'));
    if (!href) continue;
    const file=path.join(path.dirname(opf),decodeURIComponent(href.split('#')[0]));
    const page=load((await read(file)).toString('utf8'));
    page('script,style,iframe,object,svg,form').remove();
    const title=page('h1,h2,h3').first().text().trim() || page('title').text().trim() || '第 '+(chapters.length+1)+' 节';
    const body=page('body');
    // Convert markup into plain paragraphs. Only locally decoded raster images are retained.
    for (const el of body.find('img').toArray()) {
      const src=page(el).attr('src') || '';
      const name=path.join(path.dirname(file),decodeURIComponent(src));
      const ext=path.extname(name).toLowerCase();
      if (/^\.(png|jpe?g|gif|webp)$/.test(ext) && zip.file(name)) {
        const data=await read(name);
        page(el).replaceWith('\n'+ 'data:image/'+(ext==='.jpg'?'jpeg':ext.slice(1))+';base64,'+data.toString('base64')+'\n');
      } else page(el).remove();
    }
    body.find('p,div,h1,h2,h3,h4,li,br,section,blockquote').append('\n');
    const links=targets.get(file);
    const markers:{title:string,navigation:boolean}[]=[];
    const standaloneToc=contentsFiles.has(file);
    const structural=body.find('h1,h2').filter((_,n)=>!page(n).closest('nav').length);
    const elements=body.find('[id],a[name],h1,h2').toArray();
    // Place temporary markers in the text stream to locate fragment targets.
    // Removing them before trimming preserves paragraph offsets from old caches.
    for(const elem of elements){
      const label=links?.get(page(elem).attr('id')??page(elem).attr('name')??'');
      const heading=!standaloneToc && structural.length>1 && page(elem).is('h1,h2') && !page(elem).closest('nav').length;
      const markerTitle=label || (heading?page(elem).text().trim():'');
      if(markerTitle) page(elem).before('\u0001'+(markers.push({title:markerTitle,navigation:!!label})-1)+'\u0002');
    }
    const blocks:string[]=[];
    const positions=new Map<number,string>();
    const headings=new Map<number,string>();
    const rootLabel=links?.get('') || (body.attr('id') && links?.get(body.attr('id')!));
    if(rootLabel) positions.set(0,rootLabel);
    for(const line of body.text().split(/\n+/)){
      const value=line.replace(/\u0001(\d+)\u0002/g,(_,key)=>{
        const marker=markers[Number(key)];
        if(marker) (marker.navigation?positions:headings).set(blocks.length,marker.title);
        return '';
      }).trim();
      if(value) blocks.push(value);
    }
    const removed=Number(blocks[0]===title);
    if(removed) blocks.shift();
    if (blocks.length) {
      for(const [offset,label] of positions){
        const block=Math.max(0,offset-removed);
        if(block<blocks.length) navigation.push({chapter:chapters.length,block,title:label});
      }
      const headingEntries=Array.from(headings,([offset,title])=>({block:Math.max(0,offset-removed),title})).filter(h=>h.block<blocks.length);
      chapters.push({title:standaloneToc?'目录':title,blocks,contentsOnly:standaloneToc,headings:headingEntries});
    }
  }
  if (!chapters.length) throw Error('没有可读章节，请选择无 DRM 的文字 EPUB');
  return {title:doc('metadata').children().filter((_,el)=>el.name.split(':').pop()==='title').first().text() || fallback,chapters,format:'epub',navigation};
}

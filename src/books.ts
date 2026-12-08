import JSZip from 'jszip';
import {load} from 'cheerio';
import {posix as path} from 'node:path';

export type Chapter = {title:string, blocks:string[]};
export type Book = {title:string, chapters:Chapter[]};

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
  return {title,chapters};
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
  const chapters:Chapter[]=[];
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
    const blocks=body.text().split(/\n+/).map(s=>s.trim()).filter(Boolean);
    if (blocks[0]===title) blocks.shift();
    if (blocks.length) chapters.push({title,blocks});
  }
  if (!chapters.length) throw Error('没有可读章节，请选择无 DRM 的文字 EPUB');
  return {title:doc('metadata').children().filter((_,el)=>el.name.split(':').pop()==='title').first().text() || fallback,chapters};
}

import type {Book, Chapter} from './books';

export type Position = {chapter:number, block:number};
export type ChapterStart = Position & {title:string};

const generatedTitle = /^第 \d+ 节$/;
const contentsTitle = /^(?:目\s*录|(?:table of )?contents)$/i;
const numberedTitle = /^(?:第\s*[零〇一二三四五六七八九十百千万两0-9０-９]+\s*(?:章|回|卷|部分)|chapter\s+\d+\b)/i;
const extraTitle = /^(?:序言|前言|引言|结语|后记|致谢|附录(?:[A-Z一二三四五六七八九十\d](?:\s.*)?)?)$/i;
const normalize = (title:string) => title.replace(/\s+/g,'').toLowerCase();
function isHeading(text:string) {
  return text.length <= 100 && (numberedTitle.test(text) || extraTitle.test(text));
}

// Legacy coordinates use the spine file and paragraph. Keep them as the storage
// format so old bookmarks, excerpts and progress also survive a later reimport.
export function indexBook(source:Book) {
  const pages=source.chapters;
  const offsets:number[]=[];
  const blocks:string[]=[];
  for(const page of pages){
    offsets.push(blocks.length);
    for(const block of page.blocks) blocks.push(block);
  }
  const starts=new Map<number,string>();
  const epub=source.format==='epub' || (!source.format && pages.some(p=>
    generatedTitle.test(p.title) || p.blocks.filter(isHeading).length>=2));
  const explicit=new Map<number,ChapterStart[]>();
  for(const item of source.navigation??[]){
    if(!explicit.has(item.chapter)) explicit.set(item.chapter,[]);
    explicit.get(item.chapter)!.push(item);
  }
  let foundHeading=false;
  pages.forEach((page,pageIndex)=>{
    const base=offsets[pageIndex];
    const targets=explicit.get(pageIndex)??[];
    if(!epub || !generatedTitle.test(page.title) || pageIndex===0) starts.set(base,page.title);
    if(!epub) return;
    const hasInnerTarget=targets.some(t=>t.block>0);
    if(!hasInnerTarget && !page.contentsOnly){
      const structure=new Map(page.headings?.map(h=>[h.block,h.title]));
      // A printed contents page often repeats the same consecutive headings
      // that appear again, separated by prose, in the body.
      let i=0;
      while(i<page.blocks.length){
        const line=page.blocks[i];
        if(contentsTitle.test(line)){
          starts.set(base+i,'目录');
          i++;
          continue;
        }
        if(!isHeading(line)){
          const title=structure.get(i);
          if(title){starts.set(base+i,title);foundHeading=true;}
          i++;
          continue;
        }
        const begin=i;
        const seen=new Set<string>();
        const numbers=new Set<string>();
        while(i<page.blocks.length && isHeading(page.blocks[i])){
          const key=normalize(page.blocks[i]);
          const number=key.match(/^(?:第[零〇一二三四五六七八九十百千万两0-9０-９]+(?:章|回|卷|部分)|chapter\d+)/)?.[0];
          if(seen.has(key) || (number && numbers.has(number))) break;
          seen.add(key);
          if(number) numbers.add(number);
          i++;
        }
        const isList=i-begin>=2 && (contentsTitle.test(page.blocks[begin-1]??'') ||
          (begin===0 && contentsTitle.test(page.title)) ||
          (i-begin>=3 && page.blocks.slice(i).some(text=>text.length<=100 && seen.has(normalize(text)))));
        if(isList) continue;
        for(let j=begin;j<i;j++){
          starts.set(base+j,page.blocks[j].replace(/\s+/g,' '));
          foundHeading=true;
        }
      }
    }
    for(const t of targets) starts.set(base+t.block,t.title);
  });
  if(epub && !foundHeading && !explicit.size) pages.forEach((p,i)=>starts.set(offsets[i],p.title));
  const boundaries=[...starts.keys()].sort((a,b)=>a-b);
  const bodyStarts:number[]=[];
  const chapters:Chapter[]=boundaries.map((start,i)=>{
    const title=starts.get(start)!;
    const end=boundaries[i+1]??blocks.length;
    const skipTitle=epub && start+1<end && normalize(title)===normalize(blocks[start]);
    const body=start+Number(skipTitle);
    bodyStarts.push(body);
    return {title,blocks:blocks.slice(body,end)};
  });
  function containing(starts:number[],offset:number){
    let lo=0,hi=starts.length-1;
    while(lo<hi){
      const mid=Math.ceil((lo+hi)/2);
      if(starts[mid]<=offset) lo=mid; else hi=mid-1;
    }
    return lo;
  }
  function toReader(pos:Position):Position{
    const page=pages[pos.chapter];
    if(!page) return {chapter:0,block:0};
    const offset=offsets[pos.chapter]+Math.max(0,Math.min(pos.block,page.blocks.length-1));
    const chapter=containing(boundaries,offset);
    return {chapter,block:Math.max(0,offset-bodyStarts[chapter])};
  }
  function toStorage(pos:Position):Position{
    const offset=bodyStarts[pos.chapter]+pos.block;
    const chapter=containing(offsets,offset);
    return {chapter,block:offset-offsets[chapter]};
  }
  return {book:{title:source.title,chapters},toReader,toStorage};
}

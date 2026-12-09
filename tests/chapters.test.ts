import {test} from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {parseEpub,parseTxt} from '../src/books';
import {indexBook} from '../src/chapters';

for(const version of [2,3]) test('EPUB '+version+' follows nested navigation into one spine document',async()=>{
  const zip=new JSZip();
  zip.file('META-INF/container.xml','<container><rootfile full-path="OPS/book.opf"/></container>');
  const item=version===3?'properties="nav"':'media-type="application/x-dtbncx+xml"';
  zip.file('OPS/book.opf','<package><manifest><item id="toc" href="toc/index" '+item+'/>'+
    '<item id="body" href="text/body.xhtml"/></manifest><spine><itemref idref="body"/></spine></package>');
  const href='../text/body.xhtml#';
  zip.file('OPS/toc/index',version===3
    ? '<html><body><nav epub:type="toc"><ol><li><a href="'+href+'a">源起</a><ol><li><a href="'+href+'b%202">转折</a></li></ol></li></ol></nav></body></html>'
    : '<ncx><navMap><navPoint><navLabel><text>源起</text></navLabel><content src="'+href+'a"/><navPoint><navLabel><text>转折</text></navLabel><content src="'+href+'b%202"/></navPoint></navPoint></navMap></ncx>');
  zip.file('OPS/text/body.xhtml','<html><body><p>卷首</p><p id="a">甲</p><p>乙</p><a name="b 2"></a><p>丙</p></body></html>');
  const raw=await parseEpub(await zip.generateAsync({type:'nodebuffer'}),'样书');
  const edition=indexBook(raw);
  assert.deepEqual(edition.book.chapters.map(c=>[c.title,c.blocks]),[
    ['第 1 节',['卷首']],['源起',['甲','乙']],['转折',['丙']]
  ]);
});

test('old cached spine chunks keep source positions across real chapters',()=>{
  const old={title:'样书',chapters:[
    {title:'第 1 节',blocks:['目录','第一部分 上','第1章 起','第2章 终','第一部分','上','第1章\u00a0起','甲']},
    {title:'第 2 节',blocks:['乙','第2章 终','丙']}
  ]};
  const edition=indexBook(old);
  assert.deepEqual(edition.book.chapters.map(c=>c.title),['目录','第一部分','第1章 起','第2章 终']);
  const saved={chapter:1,block:0};
  assert.deepEqual(edition.toReader(saved),{chapter:2,block:1});
  assert.deepEqual(edition.toStorage(edition.toReader(saved)),saved);
  assert.deepEqual(edition.book.chapters[2].blocks,['甲','乙']);
});

test('TXT chapters and positions retain their original numbering',()=>{
  const book=parseTxt(Buffer.from('第1章 起\n段落\n第2章 终\n结尾'),'样书');
  const edition=indexBook(book);
  assert.deepEqual(edition.book.chapters,book.chapters);
  assert.deepEqual(edition.toReader({chapter:1,block:0}),{chapter:1,block:0});
});

test('without navigation use structural headings even when they have no numbers',async()=>{
  const zip=new JSZip();
  zip.file('META-INF/container.xml','<container><rootfile full-path="book.opf"/></container>');
  zip.file('book.opf','<package><manifest><item id="x" href="x.xhtml"/></manifest><spine><itemref idref="x"/></spine></package>');
  zip.file('x.xhtml','<body><h1>相遇</h1><p>甲</p><h2>离别</h2><p>乙</p></body>');
  const raw=await parseEpub(await zip.generateAsync({type:'nodebuffer'}),'样书');
  assert.deepEqual(indexBook(raw).book.chapters,[
    {title:'相遇',blocks:['甲']},{title:'离别',blocks:['乙']}
  ]);
});

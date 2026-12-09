import * as vs from 'vscode';
import {randomBytes,createHash} from 'node:crypto';
import {basename,extname} from 'node:path';
import {Book,parseTxt,parseEpub} from './books';
import {indexBook,Position} from './chapters';

type Entry={id:string,title:string,opened?:number};
type Remote={bookId:string,title:string,author?:string,deepLink?:string,readerLink?:string,readUpdateTime?:number,progress?:number};
export function activate(ctx:vs.ExtensionContext) {
  const state=ctx.globalState;
  const library=()=>state.get<Entry[]>('library',[]);
  const asset=(name:string)=>vs.Uri.joinPath(ctx.extensionUri,'media',name);
  const file=(id:string)=>vs.Uri.joinPath(ctx.globalStorageUri,id+'.json');
  let rightPanel:vs.WebviewPanel|undefined;
  let resumeSide:(()=>Promise<void>)|undefined, resumeRight:(()=>Promise<void>)|undefined;
  function attach(web:vs.Webview, side:boolean) {
    let book:Book|undefined, current='', chapter=0;
    let edition:ReturnType<typeof indexBook>;
    let remote:Remote[]=[];
    let returnPoint:Position|undefined;
    async function jump(pos:Position) {
      await state.update('pos.'+current,edition.toStorage(pos));
      await showChapter(pos.chapter,pos.block);
    }
    async function readingTools(m:{block:number,selectedBlock:number,text:string}) {
      if(!book) return;
      const origin={chapter,block:m.block};
      const key='marks.'+current;
      const marks=state.get<(Position & {label:string})[]>(key,[]);
      const choices=['全文搜索','添加书签','书签与摘录'];
      if(m.text && m.selectedBlock>=0) choices.unshift('保存选中摘录');
      if(returnPoint) choices.push('返回搜索前位置');
      const action=await vs.window.showQuickPick(choices,{title:'阅读工具'});
      if(action==='全文搜索'){
        const query=(await vs.window.showInputBox({prompt:'搜索整本书'}))?.trim();
        if(!query) return;
        const hits:(Position & {label:string,description:string})[]=[];
        book.chapters.forEach((c,chapter)=>c.blocks.forEach((s,block)=>{
          if(s.startsWith('data:image/')) return;
          const i=s.toLowerCase().indexOf(query.toLowerCase());
          if(i>=0) hits.push({chapter,block,label:s.slice(Math.max(0,i-16),i+query.length+35),description:c.title});
        }));
        if(!hits.length){vs.window.showInformationMessage('全书没有匹配段落');return;}
        const hit=await vs.window.showQuickPick(hits,{title:'搜索结果 · '+hits.length+' 个段落'});
        if(hit){returnPoint=origin;await jump(hit);}
      } else if(action==='返回搜索前位置' && returnPoint){
        await jump(returnPoint);returnPoint=undefined;
      } else if(action==='书签与摘录'){
        if(!marks.length){vs.window.showInformationMessage('还没有书签或摘录');return;}
        const hit=await vs.window.showQuickPick(marks,{title:'书签与摘录'});
        if(hit) await jump(edition.toReader(hit));
      } else if(action==='添加书签' || action==='保存选中摘录'){
        const block=action==='添加书签'?m.block:m.selectedBlock;
        const label=action==='添加书签'?book.chapters[chapter].title+' · 第 '+(block+1)+' 段':m.text;
        await state.update(key,[...marks,{label,...edition.toStorage({chapter,block})}]);
        vs.window.showInformationMessage('已保存');
      }
    }
    const shelf=()=>{current=''; book=undefined; return web.postMessage({kind:'shelf',local:library(),remote:remote.map(b=>({id:b.bookId,title:b.title,author:b.author,updated:b.readUpdateTime,progress:b.progress}))});};
    function showChapter(index:number,block=0) {
      if (!book || !Number.isInteger(index) || !book.chapters[index]) return;
      chapter=index;
      return web.postMessage({kind:'read',id:current,index,count:book.chapters.length,...book.chapters[index],bookTitle:book.title,block,mixPercent:state.get<number>('mixPercent')});
    }
    async function open(id:string) {
      if (!library().some(b=>b.id===id)) return;
      const loaded=JSON.parse(Buffer.from(await vs.workspace.fs.readFile(file(id))).toString()) as Book;
      if(current!==id) returnPoint=undefined;
      edition=indexBook(loaded);
      book=edition.book; current=id;
      const pos=edition.toReader(state.get<Position>('pos.'+id,{chapter:0,block:0}));
      await state.update('entrance',side?'side':'right');
      await state.update('library',library().map(b=>b.id===id?{...b,opened:Date.now()}:b));
      await state.update('last',id);
      await showChapter(pos.chapter,pos.block);
    }
    async function importBook() {
      const files=await vs.window.showOpenDialog({filters:{'电子书':['txt','epub']},canSelectMany:false});
      if (!files?.length) return;
      return importFile(files[0]);
    }
    async function importFile(uri:vs.Uri) {
      if ((await vs.workspace.fs.stat(uri)).size>32*1024*1024) throw Error('初版支持 32 MB 以内的书籍');
      const data=Buffer.from(await vs.workspace.fs.readFile(uri));
      const id=createHash('sha256').update(data).digest('hex');
      const exists=library().some(b=>b.id===id);
      const ext=extname(uri.path).toLowerCase(), title=basename(uri.path,extname(uri.path));
      const needsNavigation=exists && ext==='.epub' &&
        !JSON.parse(Buffer.from(await vs.workspace.fs.readFile(file(id))).toString()).format;
      if (!exists || needsNavigation) {
        const parsed=ext==='.epub'?await parseEpub(data,title):parseTxt(data,title);
        await vs.workspace.fs.createDirectory(ctx.globalStorageUri);
        const staged=vs.Uri.joinPath(ctx.globalStorageUri,id+'.'+randomBytes(8).toString('hex')+'.tmp');
        try {
          await vs.workspace.fs.writeFile(staged,Buffer.from(JSON.stringify(parsed)));
          await vs.workspace.fs.rename(staged,file(id),{overwrite:true});
        } catch(error) {
          await vs.workspace.fs.delete(staged).then(()=>{},()=>{});
          throw error;
        }
        if(!library().some(b=>b.id===id)) await state.update('library',[...library(),{id,title:parsed.title}]);
      }
      return id;
    }
    async function api(key:string,api_name:string,params={}) {
      const res=await fetch('https://i.weread.qq.com/api/agent/gateway',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({api_name,skill_version:'1.0.6',...params}),signal:AbortSignal.timeout(15000),redirect:'error'});
      if (!res.ok) throw Error('微信读书请求失败（HTTP '+res.status+'），请检查网络或重新连接');
      const json=await res.json() as any;
      if (Number(json.errcode || 0)!==0) throw Error('微信读书返回错误 '+Number(json.errcode)+'，请重新连接或稍后重试');
      return json.data ?? json;
    }
    async function sync(reconnect:boolean) {
      let key=reconnect?undefined:await ctx.secrets.get('weread');
      if (!key) key=(await vs.window.showInputBox({password:true,ignoreFocusOut:true,prompt:'输入微信读书官方 API Key',placeHolder:'wrk-…'}))?.trim();
      if (!key) return;
      const data=await api(key,'/shelf/sync');
      if (!Array.isArray(data.books)) throw Error('书架响应缺少电子书列表');
      await ctx.secrets.store('weread',key);
      remote=data.books.filter((b:Remote)=>typeof b.bookId==='string' && typeof b.title==='string');
      remote.sort((a,b)=>(b.readUpdateTime||0)-(a.readUpdateTime||0));
      await shelf();
    }
    async function selectRemote(id:string,manage=false) {
      const entry=remote.find(b=>b.bookId===id);
      if (!entry) return;
      const linked=state.get<string>('link.'+id);
      const hasLocal=!!linked && library().some(b=>b.id===linked);
      if (!manage && hasLocal) return open(linked!);
      const link=entry.readerLink || entry.deepLink;
      const choices=[hasLocal?'更换本地版本':'关联本地版本','查看微信阅读进度','个人划线'];
      if (link) choices.push('打开微信读书');
      const action=await vs.window.showQuickPick(choices,{title:entry.title});
      if (action===choices[0]) {
        const selected=await vs.window.showQuickPick([...library().map(b=>({label:b.title,id:b.id})),{label:'从文件导入…',id:''}],{title:'选择对应的本地版本'});
        if (!selected) return;
        const local=selected.id || await importBook();
        if (local) { await state.update('link.'+id,local); await open(local); }
      } else if(action==='个人划线'){
        const key=await ctx.secrets.get('weread');
        if(!key) throw Error('请重新连接微信读书');
        const data=await api(key,'/book/bookmarklist',{bookId:id});
        const notes:{label:string,description:string}[]=(data.updated??[]).filter((n:any)=>typeof n.markText==='string' && n.markText.trim()).map((n:any)=>({
          label:n.markText,description:data.chapters?.find((c:any)=>c.chapterUid===n.chapterUid)?.title??''
        }));
        if(!notes.length){vs.window.showInformationMessage('本书暂无个人划线');return;}
        const note=await vs.window.showQuickPick(notes,{title:'个人划线 · '+entry.title});
        if(!note) return;
        if(hasLocal){
          const local:Book=JSON.parse(Buffer.from(await vs.workspace.fs.readFile(file(linked!))).toString());
          const matches:Position[]=[];
          indexBook(local).book.chapters.forEach((c,chapter)=>c.blocks.forEach((s,block)=>{
            if(!s.startsWith('data:image/') && s.includes(note.label)) matches.push({chapter,block});
          }));
          if(matches.length===1 && await vs.window.showInformationMessage(note.label,'跳到本地原文')==='跳到本地原文'){
            await open(linked!);await jump(matches[0]);return;
          }
          if(matches.length===1) return;
        }
        await vs.window.showInformationMessage(note.label,{modal:true,detail:'当前没有唯一匹配的本地段落'});
      } else if (action==='打开微信读书' && link) {
        const url=vs.Uri.parse(link);
        if (url.scheme==='weread' || (url.scheme==='https' && /^(?:[a-z0-9-]+\.)*weread\.qq\.com$/i.test(url.authority))) await vs.env.openExternal(url);
        else throw Error('未识别的微信读书链接');
      } else if (action==='查看微信阅读进度') {
        const key=await ctx.secrets.get('weread');
        if (!key) throw Error('请先连接微信书架');
        const progress=(await api(key,'/book/getprogress',{bookId:id})).book?.progress;
        if(typeof progress==='number'){entry.progress=progress;await shelf();}
        vs.window.showInformationMessage(typeof progress==='number'?entry.title+' · 微信阅读进度 '+progress+'%':'暂无微信阅读进度');
      }
    }
    async function handle(m:any) {
      switch(m.action) {
        case 'setMixPercent':
          if(Number.isInteger(m.value) && m.value>=0 && m.value<=90 && m.value%10===0) await state.update('mixPercent',m.value);
          break;
        case 'ready': {const id=state.get<string>('last'); if (id && library().some(b=>b.id===id)) await open(id); else await shelf(); break;}
        case 'shelf': await shelf(); break;
        case 'import': {const id=await importBook(); if (id) await open(id); break;}
        case 'folder': {
          const folders=await vs.window.showOpenDialog({canSelectFolders:true,canSelectFiles:false,canSelectMany:false});
          if (!folders?.length) break;
          const failures:string[]=[];
          let processed=0;
          for (const [name,type] of await vs.workspace.fs.readDirectory(folders[0])) {
            if(type!==vs.FileType.File || !/\.(txt|epub)$/i.test(name)) continue;
            try {await importFile(vs.Uri.joinPath(folders[0],name));processed++;}
            catch {failures.push(name);}
          }
          vs.window.showInformationMessage('已处理 '+processed+' 本'+(failures.length?'；失败：'+failures.join('、'):''));
          await shelf();break;
        }
        case 'remove': {
          const selected=await vs.window.showQuickPick(library().map(b=>({label:b.title,id:b.id})),{title:'选择从书架移出的书籍'});
          if(selected && await vs.window.showWarningMessage('从本地书架移出《'+selected.label+'》？',{modal:true},'移出')==='移出'){
            await state.update('library',library().filter(b=>b.id!==selected.id));
            await vs.workspace.fs.delete(file(selected.id));
            await shelf();
          }
          break;
        }
        case 'open': await open(m.id); break;
        case 'sync': case 'connect': await sync(m.action==='connect'); break;
        case 'remote': case 'manageRemote': await selectRemote(m.id,m.action==='manageRemote'); break;
        case 'chapter': if (book && Number.isInteger(m.index) && book.chapters[m.index]) await jump({chapter:m.index,block:0}); break;
        case 'tools': await readingTools(m); break;
        case 'toc': if (book) {
          const picked=await vs.window.showQuickPick(book.chapters.map((c,index)=>({label:c.title,index})),{title:'目录'});
          if (picked) await handle({action:'chapter',index:picked.index});
        } break;
        case 'pos': if (book && m.id===current && m.index===chapter && Number.isInteger(m.block) && m.block>=0 && m.block<book.chapters[chapter].blocks.length) await state.update('pos.'+current,edition.toStorage({chapter,block:m.block})); break;
      }
    }
    const resume=async()=>{await handle({action:'ready'});};
    if(side) resumeSide=resume; else resumeRight=resume;
    let queue=Promise.resolve();
      const nonce=randomBytes(18).toString('hex');
      web.options={enableScripts:true,localResourceRoots:[vs.Uri.joinPath(ctx.extensionUri,'media')]};
      web.onDidReceiveMessage(m=>{queue=queue.then(()=>handle(m)).catch(e=>{vs.window.showErrorMessage('weixinreader · '+e.message);});});
      web.html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${web.cspSource}; script-src 'nonce-${nonce}'"><link rel="stylesheet" href="${web.asWebviewUri(asset('reader.css'))}"></head><body><main id="app"></main><script nonce="${nonce}" src="${web.asWebviewUri(asset('reader.js'))}"></script></body></html>`;
  }
  ctx.subscriptions.push(vs.window.registerWebviewViewProvider('inkShelf.reader',{
    resolveWebviewView(view){attach(view.webview,true);view.onDidDispose(()=>{resumeSide=undefined;});}
  },{webviewOptions:{retainContextWhenHidden:true}}));
  ctx.subscriptions.push(vs.commands.registerCommand('inkShelf.move',async()=>{
    await vs.commands.executeCommand('inkShelf.reader.focus');
    await vs.commands.executeCommand('workbench.action.moveFocusedView','inkShelf.reader');
  }));
  ctx.subscriptions.push(vs.commands.registerCommand('inkShelf.right',async()=>{
    if (rightPanel) {rightPanel.reveal();return;}
    await vs.commands.executeCommand('workbench.action.newGroupRight');
    rightPanel=vs.window.createWebviewPanel('inkShelf.rightReader','weixinreader',vs.ViewColumn.Active,{retainContextWhenHidden:true});
    rightPanel.onDidDispose(()=>{rightPanel=undefined;});
    attach(rightPanel.webview,false);
  }));
  ctx.subscriptions.push(vs.commands.registerCommand('inkShelf.resume',async()=>{
    const side=state.get('entrance','right' as string)==='side';
    const existing=side?resumeSide:rightPanel && resumeRight;
    await vs.commands.executeCommand(side?'inkShelf.reader.focus':'inkShelf.right');
    if(existing) await existing();
  }));
  ctx.subscriptions.push(vs.commands.registerCommand('inkShelf.open',()=>vs.commands.executeCommand('inkShelf.reader.focus')));
}


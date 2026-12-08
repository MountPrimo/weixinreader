const api = acquireVsCodeApi();
const app = document.querySelector('#app');
const prefs = api.getState() || {};
function applyPrefs() {
  document.body.dataset.theme = prefs.theme || 'gold';
  document.body.dataset.size = String(prefs.size || 16);
  api.setState(prefs);
}
applyPrefs();
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const send = (action, extra = {}) => api.postMessage({action, ...extra});
function button(label, click) {
  const b = el('button', label);
  b.onclick = click;
  return b;
}
let save = () => {};
function showShelf(m) {
  const tools = el('header');
  tools.append(button('导入书籍', () => send('import')), button('连接微信', () => send('connect')));
  tools.append(button('导入目录',()=>send('folder')),button('移出',()=>send('remove')));
  tools.style.flexWrap='wrap';
  app.append(tools);
  const list = el('section');
  const filter=el('input');
  filter.placeholder='按书名筛选';
  filter.setAttribute('aria-label',filter.placeholder);
  filter.oninput=()=>{for(const row of list.querySelectorAll('[data-title]')) row.hidden=!row.dataset.title.includes(filter.value.trim().toLowerCase());};
  list.append(filter);
  const recent=m.local.filter(b=>b.opened).sort((a,b)=>b.opened-a.opened).slice(0,5);
  for (const [heading, books, action] of [...(recent.length?[['最近阅读',recent,'open']]:[]),['本地书架',m.local,'open'],['微信书架',m.remote,'remote']]) {
    list.append(el('h2',heading));
    if (action==='remote') list.append(button('刷新电子书',()=>send('sync')));
    for (const b of books) {
      const row=button(b.title,()=>send(action,{id:b.id}));
      row.className='book'; row.dataset.title=b.title.toLowerCase();
      if (b.author) row.append(el('small',b.author));
      if(action==='remote'){
        const details=[b.updated?'最近阅读 '+new Date(b.updated*1000).toLocaleDateString():'',typeof b.progress==='number'?'云端 '+b.progress+'%':''].filter(Boolean);
        if(details.length) row.append(el('small',details.join(' · ')));
        const group=el('div','','remote-row');
        group.dataset.title=row.dataset.title;
        group.append(row,button('管理',()=>send('manageRemote',{id:b.id})));list.append(group);
      } else list.append(row);
    }
    if (!books.length) list.append(el('p',action==='open'?'导入 TXT 或 EPUB 开始阅读。':'连接或刷新后显示微信电子书。','muted'));
  }
  app.append(list);
}
function appendInline(node, text) {
  // Keep the original punctuation and spacing when highlighting a term.
  const term = /《[^《》\n]{1,20}》|`[^`\n]{1,40}`|[A-Za-z_]\w*(?:(?:::|[./'-])\w+)*(?:\(\))?/g;
  let end = 0;
  for (const match of text.matchAll(term)) {
    node.append(text.slice(end, match.index), el('code', match[0]));
    end = match.index + match[0].length;
  }
  node.append(text.slice(end));
}

const imageData = /^data:image\/(png|jpeg|webp|gif);base64,[a-zA-Z0-9+/=]+$/;

function mixedParagraphs(texts, percent) {
  const selected = new Set();
  if (!percent) return selected;
  const eligible = [];
  texts.forEach((text, i) => {
    if (text.trim() && !imageData.test(text)) eligible.push(i);
  });
  const count = Math.round(eligible.length * percent / 100);
  // Bisect successive intervals so raising the percentage keeps earlier selections.
  const ranges = [[0, eligible.length]];
  for (let i = 0; selected.size < count; i++) {
    const [start, end] = ranges[i];
    const mid = Math.floor((start + end) / 2);
    selected.add(eligible[mid]);
    if (start < mid) ranges.push([start, mid]);
    if (mid + 1 < end) ranges.push([mid + 1, end]);
  }
  return selected;
}

function renderBlocks(content, texts, percent, chapterIndex) {
  const anchors = [];
  const selected = mixedParagraphs(texts, percent);
  let tableBody;
  texts.forEach((text, index) => {
    const mixed = selected.has(index);
    const dialogue = /^[“「『"]|[说问答道]：[“「]/.test(text);
    const listItem = /^(?:[-•]|[一二三四五六七八九十\d]+[、.)）])/.test(text);
    const config = /^\s*(?:[{}[\]]\s*$|[\w.-]+\s*=|["'][^"']+["']\s*:|\$\s)/.test(text);
    let block;
    if (imageData.test(text)) {
      block = el('img');
      block.alt = '书中插图';
      block.src = text;
    } else if (mixed && /\S\s*[|｜]\s*\S/.test(text)) {
      if (!tableBody) {
        const table = el('table', '', 'excerpt');
        const head = table.createTHead().insertRow();
        for (const label of ['段落', '内容']) {
          const cell = el('th', label);
          cell.scope = 'col';
          head.append(cell);
        }
        tableBody = table.createTBody();
        content.append(table);
      }
      const row = tableBody.insertRow();
      row.insertCell().textContent = String(index + 1).padStart(2, '0');
      appendInline(row.insertCell(), text);
      anchors.push(row);
      return;
    } else if (mixed && config) {
      block = el('figure', '', 'output');
      const pre = el('pre');
      appendInline(pre, text);
      block.append(el('figcaption', '❯_  read  ·  L' + (index + 1)), pre);
    } else if (mixed && listItem) {
      block = el('ul', '', 'points');
      const item = el('li');
      appendInline(item, text);
      block.append(item);
    } else {
      block = el('p');
      if (mixed && dialogue) {
        block.className = 'message';
        block.append(el('span', '≡  chapter/' + (chapterIndex + 1) + '  L' + (index + 1), 'reference'), ' ');
      }
      if (mixed) {
        appendInline(block, text);
        if (!dialogue && !block.querySelector('code')) block.className = 'passage';
      } else block.textContent = text;
    }
    tableBody = undefined;
    content.append(block);
    anchors.push(block);
  });
  return anchors;
}

function showReader(m) {
  const header=el('header');
  const content=el('article');
  content.tabIndex=0;
  content.setAttribute('aria-label',m.bookTitle+' 正文');
  const settings=el('details'), summary=el('summary','排版');
  const size=el('select'), theme=el('select');
  size.setAttribute('aria-label','字号'); theme.setAttribute('aria-label','文字配色');
  for (const n of [14,16,18,20,22]) size.add(new Option(n+' px',n));
  for (const [id,name] of [['gold','截图暗金'],['light','暖白正文'],['editor','编辑器主题']]) theme.add(new Option(name,id));
  size.value=String(prefs.size||16); theme.value=prefs.theme||'gold';
  size.onchange=()=>{prefs.size=Number(size.value);applyPrefs();};
  theme.onchange=()=>{prefs.theme=theme.value;applyPrefs();};
  const layout = el('select');
  layout.setAttribute('aria-label','混排比例');
  for (let value = 0; value <= 90; value += 10) {
    layout.add(new Option('混排 ' + value + '%', String(value)));
  }
  const legacyPercent = {plain:0, light:30, mixed:60};
  layout.value = String(m.mixPercent ?? prefs.mixPercent ?? legacyPercent[prefs.layout] ?? 60);
  const controls = el('div','','controls');
  controls.append(layout,size,theme);
  settings.append(summary,controls);
  header.append(button('书架',()=>{save();send('shelf');}),el('strong',m.bookTitle),button('目录',()=>{save();send('toc');}),settings);
  content.append(el('h1',m.title));
  let blocks=renderBlocks(content,m.blocks,Number(layout.value),m.index);
  const footer=el('footer'), step=delta=>{save();send('chapter',{index:m.index+delta});};
  const prev=button('上一章',()=>step(-1)), next=button('下一章',()=>step(1));
  prev.disabled=m.index===0; next.disabled=m.index===m.count-1;
  footer.append(prev,el('span',(m.index+1)+' / '+m.count+' 章'),next);
  app.append(header,content,footer);
  let last=m.block, timer;
  const visibleBlock=()=>{
    const top=content.getBoundingClientRect().top;
    let lo=0,hi=blocks.length-1;
    while(lo<hi) {const mid=Math.floor((lo+hi)/2);if(blocks[mid].getBoundingClientRect().bottom<=top) lo=mid+1;else hi=mid;}
    return lo;
  };
  const toolsButton=button('工具',()=>{
    const selection=window.getSelection();
    const range=selection?.rangeCount?selection.getRangeAt(0):undefined;
    const selectedBlock=range?blocks.findIndex(b=>b.contains(range.startContainer)):-1;
    send('tools',{block:visibleBlock(),selectedBlock,text:selectedBlock>=0?selection.toString().trim():''});
  });
  toolsButton.onmousedown=e=>e.preventDefault();
  header.append(toolsButton);
  const remember=()=>{
    const index=visibleBlock();
    if(index!==last){last=index;send('pos',{id:m.id,index:m.index,block:index});}
  };
  layout.onchange=()=>{
    const index=visibleBlock();
    const atStart=content.scrollTop===0;
    prefs.mixPercent=Number(layout.value);
    send('setMixPercent',{value:prefs.mixPercent});
    applyPrefs();
    content.replaceChildren(el('h1',m.title));
    blocks=renderBlocks(content,m.blocks,prefs.mixPercent,m.index);
    if(!atStart) blocks[index]?.scrollIntoView({block:'start'});
  };
  save=()=>{clearTimeout(timer);remember();};
  if (m.block>0) blocks[m.block]?.scrollIntoView({block:'start'});
  content.onscroll=()=>{clearTimeout(timer);timer=setTimeout(remember,130);};
  content.onkeydown=e=>{
    if (e.key==='ArrowRight' && !next.disabled) {e.preventDefault();step(1);}
    if (e.key==='ArrowLeft' && !prev.disabled) {e.preventDefault();step(-1);}
  };
  content.focus({preventScroll:true});
}
window.addEventListener('message',({data})=>{
  save=()=>{};app.replaceChildren();
  if (data.kind==='read') showReader(data);
  else if (data.kind==='shelf') showShelf(data);
});
window.addEventListener('pagehide',()=>save());
send('ready');

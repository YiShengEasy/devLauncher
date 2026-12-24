import { openPicker } from "./picker.js";

const $ = id => document.getElementById(id);
function button(label, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.onclick = action;
  return b;
}
function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Session only */ }
}

const special = { Escape:"Esc", Tab:"Tab", Enter:"↵", Backspace:"⌫", Delete:"⌦", " ":"␣",
  ArrowLeft:"←", ArrowUp:"↑", ArrowDown:"↓", ArrowRight:"→", Home:"Home", End:"End", PageUp:"PgUp", PageDown:"PgDn" };
const fn = Array.from({length:12}, (_,i) => "F" + (i+1));
const symbols = { Meta:"⌘", Control:"⌃", Alt:"⌥", Shift:"⇧" };
const keys = [...Object.keys(special), ...fn, ..."abcdefghijklmnopqrstuvwxyz0123456789-=[];',./\\"];
const caption = key => special[key] ?? key.toUpperCase();
const chord = entry => entry.mods.map(m=>symbols[m]).join("") + caption(entry.key);
const valid = item => keys.includes(item?.key) && Array.isArray(item.mods) &&
  item.mods.length <= 4 && item.mods.every(m => Object.hasOwn(symbols,m)) && new Set(item.mods).size === item.mods.length;

function shortcuts({t, isMac, keyPress, release, ready}) {
  const editor = $("edit-keys"), list = $("key-list");
  let storage, defaults, pinned, choices, hold;
  function set(i, item) {
    pinned[i] = item;
    save(storage,pinned);
    draw();
  }
  function renderEditor() {
    list.replaceChildren();
    for (const [i,item] of pinned.entries()) {
      const row = document.createElement("div");
      const handle = button("⠿");
      handle.setAttribute("aria-label",t("拖动排序，方向键移动","Drag or use arrow keys to reorder"));
      function move(target) {
        if (target===i || target<0 || target>=pinned.length) return;
        pinned.splice(target,0,...pinned.splice(i,1));
        save(storage,pinned);
        draw();
        list.children[target].firstChild.focus({preventScroll:true});
      }
      handle.onkeydown = e => {
        if (!["ArrowDown","ArrowUp"].includes(e.key)) return;
        e.preventDefault();
        move(i+(e.key==="ArrowDown"?1:-1));
      };
      let target;
      function reset() {
        for (const r of list.children) r.classList.remove("landing");
      }
      handle.onpointerdown = e => {
        target=i;
        handle.setPointerCapture(e.pointerId);
      };
      handle.onpointermove = e => {
        if (!handle.hasPointerCapture(e.pointerId)) return;
        reset();
        for (const [n,r] of [...list.children].entries()) {
          const box=r.getBoundingClientRect();
          if (e.clientY>=box.top && e.clientY<=box.bottom) target=n;
        }
        list.children[target].classList.add("landing");
      };
      handle.onpointercancel = reset;
      handle.onpointerup = () => { reset(); move(target); };
      const choose = button(chord(item),()=>openPicker(choose,{
        title:t("选择快捷键","Choose shortcut"),closeLabel:t("关闭","Close"),value:chord(item),
        options:choices.map(c=>({value:chord(c),label:chord(c),detail:c.name})),
        onValueChange:v=>set(i,choices.find(c=>chord(c)===v))
      }));
      choose.setAttribute("aria-haspopup","dialog");
      const edit = button(t("组合键","Custom"),()=>custom(i,item));
      row.append(handle,choose,edit);
      list.append(row);
    }
  }
  function custom(i,item) {
    const dialog = document.createElement("dialog");
    dialog.className="tool-sheet";
    dialog.setAttribute("aria-label",t("组合键","Custom shortcut"));
    const current = {key:item.key,mods:[...item.mods]};
    const mods = document.createElement("div");
    const accept = button("",()=>{set(i,current);dialog.close();});
    accept.className="primary";
    const preview=()=>{accept.textContent=t("保存 ","Save ")+chord(current);};
    for (const m of Object.keys(symbols)) {
      const b=button((isMac()?symbols[m]+" ":"")+(m==="Meta"?(isMac()?"Cmd":"Win"):m==="Control"?"Ctrl":m),()=>{
        if(current.mods.includes(m)) current.mods=current.mods.filter(k=>k!==m);
        else current.mods.push(m);
        b.setAttribute("aria-pressed",String(current.mods.includes(m)));
        preview();
      });
      b.setAttribute("aria-pressed",String(item.mods.includes(m)));
      mods.append(b);
    }
    const pick=button(t("按键 ","Key ")+caption(current.key),()=>openPicker(pick,{
      title:t("选择按键","Choose key"),closeLabel:t("关闭","Close"),value:current.key,
      options:keys.map(key=>({value:key,label:caption(key)})),
      onValueChange:key=>{current.key=key; pick.textContent=t("按键 ","Key ")+caption(key);preview();}
    }));
    pick.setAttribute("aria-haspopup","dialog");
    preview();
    dialog.append(mods,pick,button(t("取消","Cancel"),()=>dialog.close()),accept);
    dialog.onclose=()=>dialog.remove();
    editor.append(dialog);
    dialog.showModal();
  }
  function open(i) {
    release();
    renderEditor();
    editor.showModal();
    list.children[i].children[1].focus();
  }
  $("customize").onclick=()=>open(0);
  $("restore-keys").onclick=()=>{pinned=defaults.slice();save(storage,pinned);draw();};
  function draw() {
    const pins=$("pins");
    pins.replaceChildren();
    for (const [i,item] of pinned.entries()) {
      let long=false;
      const b=button(chord(item),()=>{
        if (!long && ready() && !editor.open) keyPress(item.key,false,item.mods);
        long=false;
      });
      b.title=choices.find(c=>chord(c)===chord(item))?.name || chord(item);
      b.oncontextmenu=e=>e.preventDefault();
      b.onpointerdown=()=>{
        clearTimeout(hold);
        long=false;
        hold=setTimeout(()=>{long=true;open(i);},520);
      };
      b.onpointerup=b.onpointercancel=b.onpointerleave=()=>clearTimeout(hold);
      pins.append(b);
    }
    if (editor.open) renderEditor();
  }
  return {
    start(){
      const mac=isMac(), mod=mac?"Meta":"Control";
      storage="viewer.shortcuts.v1."+(mac?"mac":"pc");
      const cmd=(key,name,mods=[mod])=>({key,name,mods});
      defaults=[cmd("Escape","Esc",[]),cmd("Tab","Tab",[]),cmd("c",t("复制","Copy")),cmd("v",t("粘贴","Paste")),
        cmd("Tab",t("切换应用","Switch apps"),[mac?"Meta":"Alt"])];
      choices=[...defaults,cmd("a",t("全选","Select all")),cmd("z",t("撤销","Undo")),cmd("s",t("保存","Save")),
        cmd("w",t("关闭标签","Close tab")),cmd("f",t("查找","Find")),cmd("p",t("快速打开","Quick open")),
        cmd("p",t("命令面板","Command palette"),[mod,"Shift"]),cmd("c",t("终端中断","Terminal interrupt"),["Control"]),
        cmd("4",t("截取区域","Capture region"),["Meta","Shift"]),cmd("Enter",t("回车","Enter"),[])];
      if (!mac) choices.splice(-3,2,cmd("s",t("截图","Screenshot"),["Meta","Shift"]));
      const value=read(storage);
      pinned=Array.isArray(value)&&value.length===defaults.length&&value.every(valid)?value:defaults.slice();
      draw();
    },
    pause(){clearTimeout(hold);editor.querySelector("dialog")?.close();editor.close();}
  };
}

function keyboard({t,keyPress,clearModifiers,togglePanel,sizeStrip}) {
  const desk=$("desk"), text=$("text"), slide=$("caret-slide");
  function mode(pc) {
    clearModifiers();
    desk.classList.toggle("pc-keys",pc);
    $("pc").setAttribute("aria-pressed",String(pc));
    $("ime").setAttribute("aria-pressed",String(!pc));
    if(pc) text.blur(); else text.focus();
    sizeStrip();
  }
  $("close-keys").onclick=()=>togglePanel(false);
  $("pc").onclick=()=>mode(true);
  $("ime").onclick=()=>mode(false);
  $("keyboard").addEventListener("click",()=>{
    if (!$("panel").hidden) mode(false);
  });
  for (const row of [fn,..."0123456789 qwertyuiop asdfghjkl zxcvbnm,./".split(" "),["Home","PageUp"," ","PageDown","End","Enter"]]) {
    const line=document.createElement("div");
    for(const key of row) line.append(button(key===" "?t("空格","Space"):caption(key),()=>keyPress(key)));
    $("pc-board").append(line);
  }
  const paste=$("phone-paste"), hint=$("paste-hint");
  let revision=0;
  paste.hidden=!navigator.clipboard?.readText;
  paste.onpointerdown=e=>e.preventDefault();
  paste.onclick=async()=>{
    const ticket=++revision;
    hint.textContent="";
    try {
      const value=await navigator.clipboard.readText();
      if(ticket!==revision || !document.hasFocus() || !readyForDraft())return;
      if(!value || /[\r\n]/.test(value) || text.value.length+value.length-(text.selectionEnd-text.selectionStart)>text.maxLength){
        hint.textContent=t("请粘贴不超过 8000 字的单行文字","Paste a single line of up to 8000 characters");
        return;
      }
      text.setRangeText(value,text.selectionStart,text.selectionEnd,"end");
      text.focus();
    } catch {
      if(ticket===revision) hint.textContent=t("请长按输入框，使用系统粘贴","Hold the input and choose Paste");
    }
  };
  function readyForDraft(){
    return !desk.hidden && !$("panel").hidden && !desk.classList.contains("pc-keys") &&
      $("live").getAttribute("aria-pressed")!=="true";
  }
  const invalidate=()=>{revision++;hint.textContent="";};
  text.addEventListener("input",invalidate);
  $("live").addEventListener("click",invalidate);
  let x;
  slide.onpointerdown=e=>{
    e.preventDefault();
    x=e.clientX;
    slide.setPointerCapture(e.pointerId);
  };
  slide.onpointermove=e=>{
    if(!slide.hasPointerCapture(e.pointerId)) return;
    const steps=Math.trunc((e.clientX-x)/14);
    if (!steps) return;
    x+=steps*14;
    for(let i=0;i<Math.min(6,Math.abs(steps));i++)keyPress(steps>0?"ArrowRight":"ArrowLeft");
  };
  slide.onclick=e=>{if(!e.detail) keyPress("ArrowRight");};
  return invalidate;
}

function launcher({send,t,release,ready,togglePanel}) {
  const sheet=$("launcher"), search=$("app-search"), list=$("app-list"), message=$("app-message");
  const favKey="viewer.pinnedApps.v1";
  const stored=read(favKey);
  const favorites=new Set(Array.isArray(stored)?stored.filter(id=>typeof id==="string").slice(0,128):[]);
  let apps=[],pending,timer,allowed=false;
  function support(value) {
    allowed=value;
    $("apps").hidden=document.querySelector('[data-control="apps"]').hidden=!value;
    if(!value) sheet.close();
  }
  function draw(){
    list.replaceChildren();
    const query=search.value.trim().toLowerCase();
    const filtered=apps.filter(a=>a.name.toLowerCase().includes(query));
    filtered.sort((a,b)=>Number(favorites.has(b.id))-Number(favorites.has(a.id)));
    for(const app of filtered) {
      const row=document.createElement("div");
      const launch=button(app.name,()=>{
        if(!allowed||!ready()||pending) return;
        pending=app.id;
        message.textContent=t("正在打开 ","Opening ")+app.name;
        send({type:"openApp",id:app.id});
        timeout();
      });
      const icon=document.createElement("b");
      icon.textContent=Array.from(app.name)[0];
      launch.prepend(icon);
      const liked=favorites.has(app.id);
      const star=button(liked?"★":"☆",()=>{
        if(liked) favorites.delete(app.id); else favorites.add(app.id);
        save(favKey,[...favorites]);draw();
      });
      star.setAttribute("aria-pressed",String(liked));
      star.setAttribute("aria-label",(liked?t("取消收藏 ","Unpin "):t("收藏 ","Pin "))+app.name);
      row.append(launch,star);
      list.append(row);
    }
    message.textContent=filtered.length?"":t("没有匹配的应用","No matching apps");
  }
  function timeout(){
    clearTimeout(timer);
    timer=setTimeout(()=>{pending=null;message.textContent=t("响应超时，请重新打开应用列表","Timed out. Reopen Apps.");},8000);
  }
  search.oninput=draw;
  $("apps").onclick=()=>{
    if(!allowed||!ready()) return;
    release();
    if(!$("panel").hidden) togglePanel(false);
    search.value="";
    apps=[];list.replaceChildren();
    message.textContent=t("正在读取 Mac 应用…","Loading apps…");
    sheet.showModal();
    send({type:"apps"});timeout();
  };
  sheet.onclose=()=>{clearTimeout(timer);pending=null;apps=[];list.replaceChildren();search.value="";};
  window.addEventListener("desktop-apps",({detail:d})=>{
    if(d.type==="support") return support(d.ok===true);
    if(!sheet.open||!allowed)return;
    if(d.type==="openApp"&&(!pending || (d.id && d.id!==pending)))return;
    clearTimeout(timer);
    pending=null;
    if(d.ok===false){message.textContent=t("操作失败，请稍后重试","Could not complete. Try again.");return;}
    if(d.type==="openApp") {sheet.close();$("screen").focus({preventScroll:true});return;}
    if(Array.isArray(d.items)){
      apps=d.items.filter(a=>typeof a?.id==="string"&&typeof a.name==="string"&&a.name).slice(0,128);
      draw();
    }
  });
  return ()=>sheet.close();
}

export function setupTools(options) {
  const pins=shortcuts(options), stopApps=launcher(options);
  const resetDraft=keyboard(options);
  return {start:pins.start,pause(){pins.pause();stopApps();resetDraft();}};
}

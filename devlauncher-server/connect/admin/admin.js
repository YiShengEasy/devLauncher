const el = id => document.getElementById(id)
const notice = msg => { el("status").textContent = msg }
function view(id) {
  for (const name of ["setup", "login", "overview"]) el(name).hidden = name !== id
  el("logout").hidden = id !== "overview"
  el("result").hidden = true
  el("result").textContent = ""
}
async function api(action, args = {}) {
  const response = await fetch("api", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...args })
  })
  if (response.status === 401) view("login")
  const data = await response.json()
  if (!response.ok) throw Error(data.error || "请求失败")
  return data
}
function task(button, run) {
  notice("")
  button.disabled = true
  run().catch(e => notice(e.message)).finally(() => {button.disabled = false})
}
function cell(tag, text) {
  const n = document.createElement(tag)
  n.textContent = text
  return n
}
async function refresh() {
  const d = await api("overview")
  view("overview")
  el("host").textContent = location.host
  el("origin").textContent = location.origin
  el("server-qr").src = "server.png"
  el("cards").replaceChildren()
  el("mode").textContent=(d.turn?"高性能 · TURN":"标准")+(d.proxy?" · 反向代理":"")
  el("address").textContent=d.ip
  el("certificate").textContent=d.certificateExpiry?new Date(d.certificateExpiry).toLocaleString():"暂未读取到证书"
  const names={invite:"生成邀请码", link:"关联设备", enroll:"加入设备组",approve:"批准设备",revoke:"撤销授权",leave:"退出设备组",bootstrap:"初始化设备组",transfer:"转移组主","issue-recovery":"生成恢复码",recover:"恢复授权",renew:"续期","join-request":"请求加入"}
  el("audit").replaceChildren()
  if(!d.audit.length) el("audit").append(cell("p","暂无授权变更。"))
  for(const item of d.audit){
    const row=document.createElement("div")
    const who=[item.Actor||"系统",item.Target].filter(Boolean).join(" → ")
    row.append(cell("strong",names[item.Action]||item.Action),cell("span",who),cell("time",new Date(item.At).toLocaleString()))
    el("audit").append(row)
  }
  for (const [title,value] of [["已登记设备", d.count],["近 5 分钟活跃",d.active],["设备组", d.groups],["同步密钥", d.keys],["快照占用", (d.size/1048576).toFixed(1)+" MiB"],["SQLite 占用",(d.dbBytes/1048576).toFixed(1)+" MiB"]]) {
    const card = document.createElement("article")
    card.append(cell("span",title),cell("b",value))
    el("cards").append(card)
  }
  el("devices").replaceChildren()
  if (!d.devices.length) el("devices").append(cell("p","尚无设备。请生成邀请码，完成第一台电脑的配对。"))
  for (const item of d.devices) {
    const row = document.createElement("div")
    row.append(cell("strong", item.Name),cell("span",item.Pending?"待批准":item.Owner?"组主":"成员"),cell("time",new Date(item.Last).toLocaleString()))
    el("devices").append(row)
  }
}
for (const action of ["login","setup"]) {
  const form = el(action)
  form.onsubmit = event => {
    event.preventDefault()
    task(form.querySelector("button"),async () => {
      const args = Object.fromEntries(new FormData(form))
      if(action==="setup" && args.password!==args.repeat) throw Error("两次输入的密码不一致")
      delete args.repeat
      const data = await api(action,args)
      form.reset()
      if(action==="login") return refresh()
      view("")
      notice(data.proxy?"设置已保存，请稍后进入管理控制台。":"设置已保存。服务器正在申请证书，请等待证书生效后访问管理控制台。")
      el("next").href="https://"+data.host+"/admin/"
      el("next").hidden=false
    })
  }
}
for(const action of ["invite","key","logout","refresh"]) {
  el(action).onclick=()=>task(el(action),async()=>{
    if(action==="refresh") return refresh()
    const data=await api(action)
    if(action==="logout") {view("login");el("overview").hidden=true;el("devices").replaceChildren();el("cards").replaceChildren();el("audit").replaceChildren();return}
    el("result").textContent=data.value
    el("result").hidden=false
  })
}
if(location.pathname==="/setup/") {
  view("setup")
  fetch("mode.json").then(r=>r.json()).then(({proxy})=>{
    if(!proxy)return
    el("guide").textContent="HTTPS 由反向代理管理。请填写当前访问的域名或公网 IP。"
    el("email-label").hidden=true
    el("setup").elements.email.disabled=true
    el("setup").querySelector("button").textContent="保存并启动"
    if(!el("setup").elements.ip.value) el("setup").elements.domain.value=location.hostname
  }).catch(()=>notice("读取部署模式失败，请刷新页面。"))
  if(/^\d+(\.\d+){3}$/.test(location.hostname)) el("setup").elements.ip.value=location.hostname
} else refresh().catch(e=>{if(el("login").hidden)notice(e.message)})

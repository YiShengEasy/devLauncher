// Resolve before the demos initialize, so localized labels and sample data agree.
const siteText = (() => {
  const key = 'devlauncher.website.language';
  const url = new URL(location.href);
  let preference = url.searchParams.get('lang');
  try { preference ||= localStorage.getItem(key); } catch {}
  const english = preference ? preference === 'en' : !navigator.language.startsWith('zh');
  const button = document.getElementById('language');
  button.onclick = () => {
    const next = english ? 'zh' : 'en';
    const target = new URL(location.href);
    try {
      localStorage.setItem(key, next);
      target.searchParams.delete('lang');
    } catch { target.searchParams.set('lang', next); }
    if (target.href === location.href) location.reload();
    else location.replace(target);
  };
  if (!english) return zh => zh;

  document.documentElement.lang = 'en';
  button.lang = 'zh-CN';
  button.textContent = '中';
  button.setAttribute('aria-label', '简体中文');
  const messages = {
    "选择系统和下载来源。Windows 请完整解压后运行 DevLauncher.exe。": "Choose a platform and mirror. On Windows, extract the entire archive before running DevLauncher.exe.",
    "原生文件互传无需安装 Node.js 或 npm。需要其他工具时，可在环境设置中检查依赖和权限。": "Native file transfers need no Node.js or npm. Check permissions and dependencies in settings as needed.",
    "开发版预览": "Development preview",
    "键盘、搜索和剪贴板开箱即用。": "Start using the keyboard, search and clipboard right away.",
    "运行记录": "Run history",
    "DevLauncher · 桌面启动器与手机远程会话": "DevLauncher · Desktop launcher & remote sessions",
    "用 DevLauncher 的虚拟键盘和全局搜索启动项目，拖文件到 Mac 灵动岛归档，在手机浏览器里取回文件、继续 Codex 会话并操作远程桌面。": "Use DevLauncher to launch projects from a virtual keyboard or global search. Drop files onto the Mac Island and access files or resume Codex chats and control the desktop.",
    "产品功能": "Features",
    "灵动岛": "Island",
    "快捷启动": "Launcher",
    "我的": "Me",
    "对话": "Chats",
    "Codex 远程": "Codex Remote",
    "文件整理": "Files",
    "项目工作台": "Workbench",
    "GitHub 仓库": "GitHub repository",
    "官网与虚拟键盘主题": "Website and keyboard theme",
    "雾银": "Silver",
    "石墨": "Graphite",
    "下载": "Download",
    "展开或收起导航": "Toggle navigation",
    "开发者的": "Developer ",
    "桌面启动器": "Launcher",
    "用 DevLauncher 一键启动应用和项目，把文件拖到 Mac 灵动岛归档。": "Use DevLauncher to launch apps and projects with a keystroke. Drop files on the Mac Island to organize them.",
    "在手机上继续对话、取文件，或用触控板操作 Mac。": "Continue chats, grab files or use your phone as a Mac trackpad.",
    "下载 DevLauncher": "Download DevLauncher",
    "看灵动岛演示": "Watch demo",
    "macOS · Windows x64 · 开发版演示": "macOS · Windows x64 · Development preview",
    "体验手机远程": "Try Remote",
    "Mac 桌面与灵动岛演示": "Mac Desktop and Island demo",
    "展开灵动岛": "Expand Island",
    "拖到这里": "Drop here",
    "示例文件，拖到灵动岛或点击选择去向": "Drag to the Island or click to choose a destination",
    "体验手机远程会话": "Try remote",
    "已连接": "Connected",
    "商城为什么没启动？": "Why did the shop fail to start?",
    "另一个项目占用了 8080 端口。": "Another project uses port 8080.",
    "已释放端口，按原方案复验。": "Port freed. Retrying the same plan.",
    "复验通过，服务已启动。": "Checks passed. Services started.",
    "Mac 灵动岛": "Mac Island",
    "拖放示例文件，体验智能归档": "Drop a sample to organize it",
    "切换演示桌面壁纸": "Switch wallpaper",
    "湖畔日出": "Sunrise",
    "海岸线": "Coast",
    "常用工具，一键直达": "Your tools, one key away",
    "把常用动作绑到键位，键盘隐藏时也能用组合键启动。临时找项目、文件和剪贴记录，直接搜。": "Use shortcuts even with the keyboard hidden. Search for projects, files and clipboard history.",
    "查看不同系统的快捷键": "Platform shortcuts",
    "虚拟键盘": "Keyboard",
    "双击": "Double-tap",
    "双击 Ctrl 唤起": "Double-tap Ctrl to open",
    "搜索": "Search",
    "键盘显示设置": "Keyboard settings",
    "键盘分页": "Keyboard pages",
    "单击执行　 Ctrl + 按键 后台执行　 右键编辑　 拖动换位": "Click to run　 Ctrl + Key Run in background　 Right-click to edit　 Drag to swap",
    "点空键绑定动作，拖动键帽换位。": "Click a blank key to bind it. Drag keys to swap.",
    "恢复示例": "Reset",
    "全局搜索": "Search",
    "筛选搜索示例": "Filter sample results",
    "搜索文件、项目、命令…": "Files, projects, commands…",
    "搜索范围": "Search scope",
    "Codex 远程 · 开发版": "Codex Remote · Preview",
    "从 Codex 对话切到远程桌面": "From Codex chat to remote desktop",
    "扫码后，在手机上继续 Codex 对话。点底部「桌面」，在 Mac 上授权后，就能搜索和收藏应用、使用快捷键和触控板。点「对话」回到原对话。": "Pair once to chat with Codex. Tap Desktop and approve on your Mac to search and star apps, use shortcuts or move the pointer. Tap Chats to return to your chat.",
    "配对与安全管理": "Pairing & security",
    "权限说明 ↗": "Permissions ↗",
    "Mac 端扫码配对与安全管理": "Mac pairing & security",
    "手机远程访问": "Remote access",
    "离线演示": "Offline demo",
    "我的设备": "My device",
    "游客模式": "Guest",
    "演示二维码，仅含说明文字": "Demo QR code containing sample text only",
    "配对码已停用": "Code disabled",
    "模拟扫码": "Simulate scan",
    "设备权限": "Device access",
    "可操作": "Control",
    "只读": "Read only",
    "项目范围": "Project scope",
    "全部项目": "All projects",
    "商城前后端": "Shop",
    "更换配对码": "New code",
    "停用配对码": "Disable code",
    "已授权设备 · 0": "Paired devices · 0",
    "返回扫码": "Scan again",
    "撤销授权": "Revoke",
    "切换演示手机": "Switch demo phone",
    "文件访问": "Files",
    "演示为个人设备预选了文件访问。使用原生模式时，请在 Mac 上单独授权文件访问。": "The demo preselects file access for personal devices. In native mode, grant file access separately on your Mac.",
    "远控需 Mac 保持唤醒，仅限有全部项目操作权限的个人设备，每次授权 15 分钟。": "Keep your Mac awake. Desktop control requires a personal device with write access to all projects. Approval lasts 15 minutes.",
    "模拟手机": "Phone demo",
    "回到 Mac 开启文件访问 ↑": "Return to Mac to allow files ↑",
    "手机演示功能": "Phone features",
    "文件": "Files",
    "配对与权限 ↑": "Pairing ↑",
    "找文件，不必记全名": "Find files by what you remember",
    "灵动岛按年月和类型归档副本，原件留在原处。只记得时间、类型或项目名，也能找到文件。": "The Island saves a copy by month and file type. Search by date, type or project, even if you forget the name.",
    "文件搜索示例": "Search examples",
    "昨天的 PDF": "Yesterday PDF",
    "今天的图片": "Today images",
    "项目:商城": "Project:Shop",
    "刚从灵动岛收下": "Received from Island",
    "本地文件库演示": "File library demo",
    "文件库": "Library",
    "搜索文件库": "Search library",
    "按名称、时间、类型查找": "Name, date or type",
    "文件分类": "File categories",
    "点开预览，标星收藏": "Click to preview, star to save",
    "在手机上看": "On phone",
    "切换环境，一键开工": "Switch environments in one click",
    "不用翻 README 找启动命令，也不用来回改 .env。选好项目和环境，工作台就会按顺序启动所需服务。": "No more digging through READMEs or editing .env files. Pick a project and start its services in order.",
    "准备环境，检查数据库并启动前后端": "Check the database and start both services",
    "切到测试环境，本机只跑前端": "Run the frontend against staging",
    "在运行记录中查看故障和复验结果": "Review failures and retries in run history",
    "项目启动演示": "Project demo",
    "我的项目": "My projects",
    "切换项目": "Switch project",
    "选择启动环境": "Choose environment",
    "服务状态": "Service status",
    "下载 DevLauncher 0.4.0 R2": "Download DevLauncher 0.4.0 R2",
    "阿里云下载 · DMG": "Alibaba Cloud · DMG",
    "阿里云下载 · ZIP": "Alibaba Cloud · ZIP",
    "阿里云 · ZIP": "Alibaba Cloud · ZIP",
    "阿里云 · 7z": "Alibaba Cloud · 7z",
    "阿里云 · SHA256": "Alibaba Cloud · SHA256",
    "版本说明 ↗": "Release notes ↗",
    "使用说明": "User guide",
    "浙ICP备2026053456号": "浙ICP备2026053456号"
};
  function translate(value) {
    const key = value.trim();
    return Object.hasOwn(messages, key) ? value.replace(key, messages[key]) : value;
  }
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (/[一-龥]/.test(node.data)) node.data = translate(node.data);
  }
  for (const node of document.querySelectorAll('[aria-label],[placeholder],[title],[value],meta[name="description"]')) {
    for (const attr of node.attributes) {
      if (/[一-龥]/.test(attr.value)) attr.value = translate(attr.value);
    }
  }
  return (_, en) => en;
})();

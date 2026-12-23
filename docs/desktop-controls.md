# DevLauncher 桌面控件规范

桌面端通过 [共享组件入口](../app/src/components/ui/controls.tsx) 使用 Base UI。控件外观由 [controls.css](../app/src/components/ui/controls.css) 统一定义。工作台、设置和内置工具使用深色主题，共享会话通过 [codexShared.css](../app/src/entry/codexShared.css) 覆盖浅色主题变量。手机 Web 与远程桌面共用触摸选择面板。

## 尺寸与文字

| density | 最小高度 | 字号 | 适用位置 |
| --- | --- | --- | --- |
| compact | 26 px | 12 px | 筛选栏、表格操作 |
| regular | 32 px | 13 px | 普通表单、弹窗和工具栏 |
| large | 36 px | 14 px | 主入口、独立窗口 |

- 正文采用系统字体栈 `--dl-font`，代码与路径使用 `--dl-mono`。说明文字、标签、正文和小标题分别用 `--dl-caption`、`--dl-font-size-sm`、`--dl-font-size` 和 `--dl-title`。
- 标准控件圆角用 `--dl-radius`，键盘焦点使用 `--dl-focus`。业务页面负责宽度、排列和分组。
- 有独立外壳的搜索输入可用 `density="plain"`。窗口交通灯、键帽、灵动岛等保留专用布局和交互。

## 选择控件

- `Button` 默认是普通按钮。表单保存显式指定 `type="submit"`。主操作用 `primary`，普通操作用 `secondary`，辅助操作用 `ghost`，删除等操作用 `danger`。自定义列表行可用 `plain`。
- `Input` 和 `TextArea` 接受原生事件与 ref。即时生效的二元设置使用 `Switch`，表单勾选用 `Input type="checkbox"`。
- `Select` 接受 `options` 或 `option` 子元素。回调 `onValueChange` 返回字符串。在数据边界转换数值。空字符串可以表示全部，禁用的空值项用作提示。
- 可供浏览的选项达到 8 项时自动切换为带搜索的 Combobox。通过 `searchable` 显式指定。短列表支持方向键和键入定位，长列表支持中文筛选。Enter 确认，Escape 关闭菜单。菜单会放在最近的原生对话框内，其他场合挂在页面根部。
- 每个下拉框和纯图标按钮提供独立的可访问名称。窗口捕获阶段的快捷键处理应先检查 `isSelectPopupTarget(event.target)`，让菜单优先处理输入。

```tsx
import { Button, Input, Select } from "@/components/ui/controls";

<label>项目名称<Input value={name} onChange={e => setName(e.target.value)} /></label>
<Select aria-label="启动方案" options={plans} value={planId} onValueChange={setPlanId} />
<Button variant="primary" type="submit">保存</Button>
```

## 手机与远程桌面

- 手机 React 页面使用 [MobilePicker](../app/codex-remote/MobilePicker.tsx)。独立手机页和远程桌面 iframe 直接调用 [openPicker](../app/src/builtins/remotedesk/viewer/picker.js)，共用 [picker.css](../app/src/builtins/remotedesk/viewer/picker.css)。业务页面只负责选项、当前值和提交逻辑。
- 为触发按钮、标题、选项和关闭操作提供中英文文案。检查深色、浅色和银灰主题下的选中标记、禁用态和触摸反馈。关闭面板后，焦点应返回触发按钮。

## 验收

在 `app` 目录运行 `npm run check:selects`，检查 `src`、`codex-remote` 和 `src-tauri/src/codex_remote/native` 的源码中是否包含原生下拉标签或直接创建原生下拉框的调用。`npm run build:remote` 在编译前执行同一检查。

在 `app` 目录运行 `npm run dev`，打开[控件预览](http://localhost:1420/?preview=ui-audit&state=controls)。可检查明细尺寸、中文搜索、空结果、禁用选项和弹窗内的焦点返回。再用[工作台预览](http://localhost:1420/?preview=operations)检查项目配置中的启动工作流、环境选择和工具窗口。

在 `app` 目录运行 `npm test` 和 `npm run build`。控件测试覆盖表单语义、工作流分组和组件复用，项目配置测试覆盖不同环境的绑定和提交行为。

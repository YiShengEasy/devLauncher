import { useState } from "react";
import { Button, Input, Modal, Select, Switch, TextArea } from "@/components/ui/controls";

const projects = ["开发工具", "工作台", "配置中心", "网关服务", "任务队列", "管理后台", "文档中心", "用户中心", "移动端", "服务监控"]
  .map((label, index) => ({ label, value: String(index) }));

// Interactive fixture for the existing UI audit route. It never launches a project.
export function ControlsPreview() {
  const [modal, setModal] = useState(false);
  const [project, setProject] = useState("0");
  const [environment, setEnvironment] = useState("local");
  const [name, setName] = useState("本地调试");
  const [notes, setNotes] = useState("");
  const [notify, setNotify] = useState(true);
  const [saved, setSaved] = useState(false);
  const picker = <Select aria-label="项目" options={projects} value={project} onValueChange={setProject} />;
  return <main className="h-dvh overflow-auto bg-[#111622] px-6 py-10 text-[var(--dl-text)]">
    <div className="mx-auto grid max-w-2xl grid-cols-1 gap-6">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold">控件预览</h1>
        <Button onClick={() => setModal(true)}>弹窗测试</Button>
      </header>
      <section className="grid min-w-0 grid-cols-1 gap-4 rounded-xl border border-white/10 bg-white/5 p-5">
        <h2 className="text-sm font-medium">按钮</h2>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => setSaved(true)}>保存</Button>
          <Button onClick={() => setSaved(false)}>取消</Button>
          <Button variant="ghost" onClick={() => setModal(true)}>查看详情</Button>
          <Button variant="danger" onClick={() => setNotes("")}>清空备注</Button>
          <Button disabled>不可用</Button>
          {saved && <span role="status" className="text-xs">已保存到预览</span>}
        </div>
      </section>
      <section className="grid min-w-0 grid-cols-1 gap-4 rounded-xl border border-white/10 bg-white/5 p-5">
        <h2 className="text-sm font-medium">表单</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="grid min-w-0 gap-2 text-xs">项目{picker}</label>
          <label className="grid min-w-0 gap-2 text-xs">环境
            <Select aria-label="环境" value={environment} onValueChange={setEnvironment}>
              <option value="local">本地开发</option>
              <option value="test">集成测试</option>
              <option value="release" disabled>生产环境</option>
            </Select>
          </label>
          <label className="grid min-w-0 gap-2 text-xs">名称
            <Input value={name} onChange={e => setName(e.target.value)} placeholder="输入名称" />
          </label>
          <label className="grid min-w-0 gap-2 text-xs">启动命令
            <Input readOnly value="npm run dev" style={{ fontFamily: "var(--dl-mono)" }} />
          </label>
        </div>
        <label className="grid gap-2 text-xs">备注
          <TextArea rows={2} placeholder="输入备注" value={notes} onChange={e => setNotes(e.target.value)} />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <label className="flex items-center gap-2 text-xs"><Input type="checkbox" defaultChecked />保存为默认配置</label>
          <Switch label="完成后通知" checked={notify} onCheckedChange={setNotify} />
        </div>
      </section>
      <section className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-white/10 bg-white/5 p-5">
        <h2 className="text-sm font-medium">尺寸</h2>
        {(["compact", "regular", "large"] as const).map((density, i) =>
          <div key={density} className="flex items-center gap-3">
            <span className="w-14 text-xs">{["紧凑", "标准", "宽松"][i]}</span>
            <Input aria-label={density} density={density} className="flex-1" placeholder="搜索项目" />
            <Button density={density} onClick={() => setModal(true)}>选择项目</Button>
          </div>)}
      </section>
    </div>
    {modal && <Modal aria-label="选择项目" dismiss={() => setModal(false)}>
      <div className="grid w-64 gap-4">
        <h2 className="text-sm font-medium">选择项目</h2>
        {picker}
        <Button variant="primary" onClick={() => setModal(false)}>完成</Button>
      </div>
    </Modal>}
  </main>;
}

import { Button } from "@/components/ui/controls";
import { colors, palette, type MarkColor } from "./colorMarks";

export function MarkPicker({ value, change }: { value?: MarkColor; change: (color: MarkColor | null) => void }) {
  return <div className="pc-mark-picker" role="group" aria-label="个人颜色标记">
    {colors.map(c=><Button key={c} type="button" aria-label={"标为"+palette[c].label}
      title={palette[c].label} aria-pressed={value===c} onClick={()=>change(c)}>
      <i style={{background:palette[c].hex}}>{value===c ? "✓" : ""}</i></Button>)}
    <Button type="button" aria-label="清除标色" title="清除标色" onClick={()=>change(null)}>×</Button>
  </div>;
}

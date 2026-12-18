import { locale, t as tr } from "./locale";
import { Alert, Button, ConfigProvider, Empty, Input, Spin, type ThemeConfig } from "antd";
import zhCN from "antd/es/locale/zh_CN";
import { X } from "lucide-react";
import { Pictures } from "./ReplyImages";
import { ControlsContext, type ActionProps, type AnswerProps, type DraftProps, type NoticeProps } from "./controls";

const theme: ThemeConfig = {
  token: {
    colorPrimary: "#1766ed", colorSuccess: "#14855f", colorWarning: "#ba6500", colorError: "#cf3547",
    colorText: "#172134", colorTextSecondary: "#58667d", colorTextPlaceholder: "#77859a",
    colorBgLayout: "#f4f6fa", colorBorder: "#d9e0eb", colorBorderSecondary: "#e8ecf3",
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif',
    fontSize: 15, borderRadius: 10, controlHeight: 40, controlHeightLG: 46,
    motionDurationFast: "0.1s", motionDurationMid: "0.16s",
  },
  components: {
    Button: { primaryShadow: "none", defaultShadow: "none", dangerShadow: "none", fontWeight: 550 },
    Input: { inputFontSize: 16, paddingInline: 12 },
    Tabs: { horizontalMargin: "0", horizontalItemPadding: "12px 0", titleFontSize: 14 },
    Switch: { trackHeight: 26, trackMinWidth: 46, handleSize: 22 },
  },
};

function Action({ type = "button", intent, ...rest }: ActionProps) {
  return <Button {...rest} htmlType={type} danger={intent === "danger"}
    type={intent === "danger" ? "primary" : intent ?? "text"} />;
}
function Feedback({ text, dismiss }: NoticeProps) {
  return <Alert className="notice" type="error" showIcon title={text}
    action={dismiss && <Button type="text" icon={<X size={18} />} aria-label={tr("关闭提示", "Dismiss")} onClick={dismiss} />} />;
}
function Blank({ children }: { children: React.ReactNode }) {
  return typeof children === "string" && children.endsWith("…")
    ? <div className="busy" role="status"><Spin />{children}</div>
    : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={children} />;
}
const controls = {
  Action, Feedback, Blank, Pictures,
  Draft: (props: DraftProps) => <Input.TextArea {...props} variant="borderless" />,
  Answer: (props: AnswerProps) => <Input {...props} />,
};

export function MobileTheme({ children }: { children: React.ReactNode }) {
  return <ConfigProvider locale={locale === "zh" ? zhCN : undefined} theme={theme} button={{ autoInsertSpace: false }} wave={{ disabled: true }}>
    <ControlsContext.Provider value={controls}>{children}</ControlsContext.Provider>
  </ConfigProvider>;
}

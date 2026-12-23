import { locale, t as tr } from "./locale";
import { Alert, Button, ConfigProvider, Empty, Input, Spin, theme as antdTheme, type ThemeConfig } from "antd";
import { useAppearance } from "./Preferences";
import zhCN from "antd/es/locale/zh_CN";
import { X } from "lucide-react";
import { Pictures } from "./ReplyImages";
import { ControlsContext, type ActionProps, type AnswerProps, type DraftProps, type NoticeProps } from "./controls";

function palette(dark: boolean): ThemeConfig {
  return {
    algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      motion: false,
      colorPrimary: dark ? "#aecdf5" : "#39424e", colorSuccess: dark ? "#69e4a9" : "#08764c", colorInfo: dark ? "#87baff" : "#145fc9", colorWarning: "#ba6500", colorError: "#d74957",
      colorText: dark ? "#f1f4f9" : "#252525", colorTextSecondary: dark ? "#c3c9d3" : "#5a5a5a",
      colorTextPlaceholder: dark ? "#a8b0c1" : "#696e75",
      colorBgContainer: dark ? "#30343e" : "#fafafa", colorBgLayout: dark ? "#20232b" : "#ededed",
      colorBorder: dark ? "#505867" : "#cecece", colorBorderSecondary: dark ? "#424753" : "#e1e1e1",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif',
      fontSize: 15, borderRadius: 13, controlHeight: 42, controlHeightLG: 46,
    },
    components: {
      Spin: { colorPrimary: dark ? "#87baff" : "#145fc9" },
      Button: { primaryShadow: "none", defaultShadow: "none", dangerShadow: "none", fontWeight: 550 },
      Input: { inputFontSize: 16, paddingInline: 12, activeShadow: "none", activeBorderColor: dark ? "#aaa" : "#737373" },
      Tabs: { horizontalMargin: "0", horizontalItemPadding: "12px 0", titleFontSize: 14 },
      Switch: { trackHeight: 26, trackMinWidth: 46, handleSize: 22 },
    },
  };
}
const lightTheme = palette(false);
const darkTheme = palette(true);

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
  Action, Feedback, Blank, Pictures, mobileChat: true,
  Draft: (props: DraftProps) => <Input.TextArea {...props} variant="borderless" />,
  Answer: (props: AnswerProps) => <Input {...props} />,
};

export function MobileTheme({ children }: { children: React.ReactNode }) {
  const { dark } = useAppearance();
  return <ConfigProvider locale={locale === "zh" ? zhCN : undefined} theme={dark ? darkTheme : lightTheme} button={{ autoInsertSpace: false }} wave={{ disabled: true }}>
    <ControlsContext.Provider value={controls}>{children}</ControlsContext.Provider>
  </ConfigProvider>;
}

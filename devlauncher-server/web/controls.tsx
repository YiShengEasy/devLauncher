import { createContext, useContext, type ComponentPropsWithoutRef, type ComponentType, type ReactNode } from "react";
import type { ReplyImage } from "./api";

// The Tauri shared window and the mobile app render the same transcript.
// Keep the mobile library and its theme out of the desktop entry point.
export type ActionProps = Pick<ComponentPropsWithoutRef<"button">,
  "children" | "className" | "disabled" | "type" | "onClick" | "aria-label" | "aria-expanded" | "aria-pressed"
> & { intent?: "primary" | "default" | "danger" };
export type DraftProps = Pick<ComponentPropsWithoutRef<"textarea">,
  "aria-label" | "value" | "disabled" | "maxLength" | "rows" | "placeholder" | "onChange" | "onKeyDown"
>;
export type AnswerProps = Pick<ComponentPropsWithoutRef<"input">,
  "aria-label" | "type" | "required" | "autoComplete" | "value" | "placeholder" | "onChange"
>;
export type NoticeProps = { text: string; dismiss?: () => void };
type Controls = {
  mobileChat?: boolean;
  Pictures?: ComponentType<{ images: ReplyImage[] }>;
  Action: ComponentType<ActionProps>;
  Draft: ComponentType<DraftProps>;
  Answer: ComponentType<AnswerProps>;
  Feedback?: ComponentType<NoticeProps>;
  Blank?: ComponentType<{ children: ReactNode }>;
};

export const ControlsContext = createContext<Controls>({
  Action: ({ intent: _intent, ...props }) => <button {...props} />,
  Draft: props => <textarea {...props} />,
  Answer: props => <input {...props} />,
});

export const useControls = () => useContext(ControlsContext);

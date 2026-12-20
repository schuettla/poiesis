import type { ReactNode } from "react";
import "../../routes/Tools.css";

/** One setting that belongs to a tool: its words on the left, its control on the
 * right. `group` for a control that is several buttons, which a label can't name. */
export default function ToolSetting({
  title,
  hint,
  group,
  children,
}: {
  title: string;
  hint?: ReactNode;
  group?: boolean;
  children: ReactNode;
}) {
  const Tag = group ? "div" : "label";
  return (
    <div className="tools-setting">
      <Tag className="tools-setting-line">
        <span className="tools-setting-title">{title}</span>
        {children}
      </Tag>
      {hint && <p className="tools-setting-hint">{hint}</p>}
    </div>
  );
}

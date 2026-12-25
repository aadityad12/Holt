/**
 * What the agent of a chat may do without asking, beside its model and effort. The server and
 * the runner hold the level; this control only shows it and asks for another.
 */
import {
  CHAT_PERMISSION_NAMES,
  CHAT_PERMISSIONS,
  type ChatPermission,
  type SessionMode,
} from "@holt/shared";
import { useState } from "react";
import { EyeIcon, PencilIcon, UnlockIcon } from "./icons.js";
import { Menu, Option } from "./ModelPicker.js";

const ICONS: Readonly<Record<ChatPermission, () => React.JSX.Element>> = {
  read: EyeIcon,
  edit: PencilIcon,
  full: UnlockIcon,
};

const EDIT: Readonly<Record<SessionMode, string>> = {
  draft: "Changes files, builds and tests in its folder. Asks you before other steps.",
  pair: "Builds and tests in its folder. Asks you before each change and other steps.",
  own: "Reads and looks around. Asks you before other commands. You write the code.",
};

const descriptionOf = (level: ChatPermission, mode: SessionMode): string =>
  ({
    read: "Reads and searches in its folder. Changes nothing.",
    edit: EDIT[mode],
    full: "Works without asking, except to send something, touch secrets or write outside its folder. Holt does not see what a script does, and a script can use the internet. Pushing and posting to GitHub stay blocked.",
  })[level];

export function PermissionPicker({
  level,
  mode,
  fullProblem,
  disabled = false,
  placement = "up",
  onSelect,
}: {
  level: ChatPermission;
  mode: SessionMode;
  /** Why this chat may not have Full access, if so. */
  fullProblem: string | undefined;
  disabled?: boolean;
  /** Where the list opens on a wide screen: "up" from a composer at the bottom. */
  placement?: "up" | "down";
  onSelect: (level: ChatPermission) => void;
}) {
  const [open, setOpen] = useState(false);
  const Icon = ICONS[level];
  return (
    <div className="permission-picker" data-level={level}>
      <Menu
        label="Choose permission"
        listLabel="Permission"
        text={CHAT_PERMISSION_NAMES[level]}
        icon={<Icon />}
        open={open}
        onOpen={setOpen}
        disabled={disabled}
        placement={placement}
      >
        {CHAT_PERMISSIONS.map((next) => {
          const problem = next === "full" ? fullProblem : undefined;
          return (
            <Option
              key={next}
              name={CHAT_PERMISSION_NAMES[next]}
              level={next}
              description={problem ?? descriptionOf(next, mode)}
              selected={next === level}
              unavailable={problem !== undefined}
              onPick={() => {
                setOpen(false);
                if (next !== level) onSelect(next);
              }}
            />
          );
        })}
      </Menu>
    </div>
  );
}

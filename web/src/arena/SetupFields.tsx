/** The parts of a setup as form fields: for a whole setup, and for a variation of one. */
import type { ArenaRecipeDto, ChatEffort, ChatModelOption } from "@holt/shared";
import type { ArenaRecipeInput } from "../api/arena.js";
import { formatEffortLabel } from "../components/ModelPicker.js";
import { Fold } from "./common.js";
import { skillsOf, type SkillDraft } from "./difference.js";
import {
  counted,
  FileList,
  namelessFile,
  replaceAt,
  SelectField,
  TextField,
  without,
  type Problem,
} from "./fields.js";
import type { Catalog } from "./format.js";

/** The tools a match can run, by the name of the account's provider. */
const TOOLS = ["claude", "codex", "gemini"];
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const HELPER_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

type HelperDraft = ArenaRecipeDto["helper_agents"][number];

export interface Draft {
  account: string;
  model: string;
  effort: ChatEffort | null;
  prompt: string;
  skills: SkillDraft[];
  helpers: HelperDraft[];
}

interface Group {
  provider: string;
  label: string;
  tool: string;
  models: ChatModelOption[];
}

export function groupsOf(providers: Catalog["providers"]): Group[] {
  return providers.flatMap((entry) => {
    const tool = entry.kind ?? entry.provider;
    // A setup names its model, so that later runs use the same one.
    const models = entry.models.filter(({ id }) => id !== "default");
    return TOOLS.includes(tool) && models.length > 0
      ? [{ provider: entry.provider, label: entry.label, tool, models }]
      : [];
  });
}

export function draftOf(
  source: ArenaRecipeDto | undefined,
  providers: Catalog["providers"],
): Draft {
  const first = groupsOf(providers)[0];
  return {
    account: source?.provider_account ?? first?.provider ?? "",
    model: source?.model ?? first?.models[0]?.id ?? "",
    effort: source?.effort ?? null,
    prompt: source?.prompt ?? "",
    skills: skillsOf(source?.skill_files ?? []),
    helpers: source?.helper_agents ?? [],
  };
}

const toolOf = (account: string, providers: Catalog["providers"], source?: ArenaRecipeDto) =>
  groupsOf(providers).find(({ provider }) => provider === account)?.tool ?? source?.tool ?? "";

export const newSkill = (): SkillDraft => ({
  name: "",
  files: [{ path: "SKILL.md", content: "" }],
});
const isBlank = ({ name, files }: SkillDraft) =>
  name.trim() === "" && files.every(({ content }) => content.trim() === "");

/** The setup as the server takes it. A skill or file nothing was typed in is left out. */
export function inputOf(
  draft: Draft,
  name: string,
  providers: Catalog["providers"],
  source?: ArenaRecipeDto,
): ArenaRecipeInput {
  const tool = toolOf(draft.account, providers, source);
  const prompt = draft.prompt.trim();
  return {
    name,
    ...(source?.description === undefined ? {} : { description: source.description }),
    tool,
    provider_account: draft.account,
    model: draft.model,
    ...(draft.effort === null ? {} : { effort: draft.effort }),
    ...(prompt === "" ? {} : { prompt }),
    skill_files: draft.skills
      .filter((skill) => !isBlank(skill))
      .flatMap((skill) =>
        skill.files
          .filter(({ path }) => path.trim() !== "")
          .map(({ path, content }) => ({ path: `${skill.name.trim()}/${path.trim()}`, content })),
      ),
    helper_agents:
      tool !== "claude"
        ? []
        : draft.helpers.map(({ name: own, role, prompt: text, ...rest }) => ({
            ...rest,
            name: own.trim(),
            ...(role === undefined || role.trim() === "" ? {} : { role: role.trim() }),
            ...(text === undefined || text.trim() === "" ? {} : { prompt: text.trim() }),
          })),
  };
}

/** What keeps a draft from being saved, and in which field. */
export function draftProblem(
  { account, skills, helpers }: Draft,
  providers: Catalog["providers"],
): Problem | undefined {
  const names = skills.map(({ name }) => name.trim());
  for (const [index, skill] of skills.entries()) {
    if (isBlank(skill)) continue;
    const field = `skill-${index}`;
    if (!SKILL_NAME.test(names[index]!))
      return {
        field,
        text: "Give each skill a name of small letters, digits and dashes, such as “review”.",
      };
    if (names.indexOf(names[index]!) < index)
      return { field, text: "Another skill has the same name." };
    if (skill.files[0]!.content.trim() === "")
      return { field: `${field}-text`, text: "Say what the skill does." };
    const nameless = namelessFile(skill.files.slice(1));
    if (nameless !== -1)
      return {
        field: `${field}-${nameless}`,
        text: "Give this file a path, such as “checklist.md”.",
      };
  }
  const helper = helpers.findIndex(({ name }) => !HELPER_NAME.test(name.trim()));
  return helper === -1 || toolOf(account, providers) !== "claude"
    ? undefined
    : {
        field: `helper-${helper}`,
        text: "Give each helper a name of small letters, digits and dashes, such as “reviewer”.",
      };
}

interface FieldProps {
  draft: Draft;
  onChange: (change: Partial<Draft>) => void;
}

/** The efforts a model offers. A stored one it does not list stays chosen, and is marked. */
function EffortSelect({
  label,
  model,
  value,
  onChange,
}: {
  label: string;
  model: ChatModelOption | undefined;
  value: ChatEffort | null | undefined;
  onChange: (effort: ChatEffort | null) => void;
}) {
  const efforts = model?.supported_efforts ?? [];
  const isStray = value != null && !efforts.includes(value);
  if (efforts.length === 0 && !isStray) return null;
  return (
    <SelectField
      label={label}
      value={value ?? ""}
      onChange={(next) => onChange(next === "" ? null : (next as ChatEffort))}
    >
      <option value="">Default</option>
      {isStray ? <option value={value}>{formatEffortLabel(value)} (not offered now)</option> : null}
      {efforts.map((level) => (
        <option key={level} value={level}>
          {formatEffortLabel(level)}
        </option>
      ))}
    </SelectField>
  );
}

export function NoModels() {
  return (
    <p>
      Holt found no models to use. Arena needs Claude, Codex or Gemini to be set up for chats first.
    </p>
  );
}

export function ModelFields({
  draft: { account, model: modelId, effort, helpers },
  onChange,
  providers,
}: FieldProps & { providers: Catalog["providers"] }) {
  const groups = groupsOf(providers);
  const group = groups.find(({ provider }) => provider === account);
  const model = group?.models.find(({ id }) => id === modelId);
  const pick = (value: string) => {
    const cut = value.indexOf("/");
    const [provider, next] = [value.slice(0, cut), value.slice(cut + 1)];
    const offered = groups
      .find((entry) => entry.provider === provider)
      ?.models.find(({ id }) => id === next)?.supported_efforts;
    const isLost = effort !== null && offered !== undefined && !offered.includes(effort);
    onChange({ account: provider, model: next, effort: isLost ? null : effort });
  };
  return (
    <>
      <div className="arena-pair">
        <SelectField label="Model" value={`${account}/${modelId}`} onChange={pick}>
          {model === undefined ? (
            <option value={`${account}/${modelId}`}>{modelId} (not available now)</option>
          ) : null}
          {groups.map((entry) => (
            <optgroup key={entry.provider} label={entry.label}>
              {entry.models.map((option) => (
                <option key={option.id} value={`${entry.provider}/${option.id}`}>
                  {option.display_name}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>
        <EffortSelect
          label="Effort"
          model={model}
          value={effort}
          onChange={(next) => onChange({ effort: next })}
        />
      </div>
      {model === undefined ? (
        <p className="arena-notice">
          This model is not offered on this Holt now. The setup keeps it until you choose another.
        </p>
      ) : null}
      {helpers.length > 0 && group !== undefined && group.tool !== "claude" ? (
        <p className="arena-notice">
          Only Claude setups can have helpers. Saving leaves out the ones of this setup.
        </p>
      ) : null}
    </>
  );
}

export function PromptField({ draft, onChange }: FieldProps) {
  return (
    <TextField
      label="Extra instructions (optional)"
      note="Added to every task."
      rows={4}
      maxLength={16_000}
      value={draft.prompt}
      onChange={(prompt) => onChange({ prompt })}
    />
  );
}

export function SkillList({
  draft: { skills },
  onChange,
  problem,
}: FieldProps & { problem: Problem | undefined }) {
  return (
    <>
      {skills.map((skill, index) => {
        const field = `skill-${index}`;
        const [main, ...others] = skill.files;
        const change = (over: Partial<SkillDraft>) =>
          onChange({ skills: replaceAt(skills, index, over) });
        return (
          <div key={index} className="arena-item">
            <TextField
              label="Skill name"
              isCode
              placeholder="review"
              value={skill.name}
              onChange={(name) => change({ name })}
              name={field}
              problem={problem}
            />
            <TextField
              label="SKILL.md"
              isCode
              rows={6}
              value={main!.content}
              onChange={(content) => change({ files: [{ ...main!, content }, ...others] })}
              name={`${field}-text`}
              problem={problem}
            />
            <FileList
              label="Files"
              placeholder="checklist.md"
              files={others}
              onChange={(files) => change({ files: [main!, ...files] })}
              name={field}
              problem={problem}
            />
            {isBlank(skill) ? null : (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onChange({ skills: without(skills, index) })}
              >
                Remove skill
              </button>
            )}
          </div>
        );
      })}
      <button
        type="button"
        className="btn-secondary"
        onClick={() => onChange({ skills: [...skills, newSkill()] })}
      >
        Add skill
      </button>
    </>
  );
}

/** Other models the main one can hand parts of the work to. Only Claude has them. */
export function HelperList({
  draft: { account, model, helpers },
  onChange,
  providers,
  problem,
}: FieldProps & { providers: Catalog["providers"]; problem: Problem | undefined }) {
  const group = groupsOf(providers).find(({ provider }) => provider === account);
  if (group?.tool !== "claude") return null;
  return (
    <Fold label={counted("Helpers", helpers)}>
      <div className="arena-file">
        <p className="arena-note">Other models this one can hand parts of the work to.</p>
        {helpers.map((helper, index) => {
          const helperModel = group.models.find(({ id }) => id === helper.model);
          const change = (over: Partial<HelperDraft>) =>
            onChange({ helpers: replaceAt(helpers, index, over) });
          return (
            <div key={index} className="arena-item">
              <div className="arena-pair">
                <TextField
                  label="Helper name"
                  isCode
                  placeholder="reviewer"
                  value={helper.name}
                  onChange={(name) => change({ name })}
                  name={`helper-${index}`}
                  problem={problem}
                />
                <SelectField
                  label="Helper model"
                  value={helper.model}
                  onChange={(next) => change({ model: next, effort: null })}
                >
                  {helperModel === undefined ? (
                    <option value={helper.model}>{helper.model} (not available now)</option>
                  ) : null}
                  {group.models.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.display_name}
                    </option>
                  ))}
                </SelectField>
                <EffortSelect
                  label="Helper effort"
                  model={helperModel}
                  value={helper.effort}
                  onChange={(effort) => change({ effort })}
                />
              </div>
              <TextField
                label="When to use it"
                placeholder="Reviews finished code"
                maxLength={200}
                value={helper.role ?? ""}
                onChange={(role) => change({ role })}
              />
              <TextField
                label="Its instructions (optional)"
                rows={3}
                value={helper.prompt ?? ""}
                onChange={(prompt) => change({ prompt })}
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => onChange({ helpers: without(helpers, index) })}
              >
                Remove helper
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="btn-secondary"
          onClick={() =>
            onChange({
              helpers: [
                ...helpers,
                { name: "", model: group.models[0]?.id ?? model, effort: null },
              ],
            })
          }
        >
          Add helper
        </button>
      </div>
    </Fold>
  );
}

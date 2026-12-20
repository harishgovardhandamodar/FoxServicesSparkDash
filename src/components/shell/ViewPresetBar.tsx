import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  deleteViewPreset,
  readViewPresets,
  saveViewPreset,
  type PresetParams,
  type ViewPreset,
} from "../../shared/viewPresets";

export interface BuiltinPreset {
  id: string;
  label: string;
  params: PresetParams;
}

/**
 * Saved-views bar shared by the filterable pages: built-in presets shipped
 * by the page plus the user's own (persisted in this browser). Selecting a
 * preset applies it immediately; saving captures the page's current params.
 */
export function ViewPresetBar({
  kind,
  builtins,
  currentParams,
  onApply,
}: {
  kind: string;
  builtins: BuiltinPreset[];
  currentParams: PresetParams;
  onApply: (params: PresetParams) => void;
}) {
  const { t } = useTranslation("shell");
  const [customs, setCustoms] = useState<ViewPreset[]>(() => readViewPresets().filter((p) => p.kind === kind));
  const [selected, setSelected] = useState("");
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");

  const options = useMemo(
    () => [
      ...builtins.map((b) => ({ id: b.id, label: b.label, params: b.params, custom: false })),
      ...customs.map((p) => ({ id: p.id, label: p.name, params: p.params, custom: true })),
    ],
    [builtins, customs]
  );

  const apply = (id: string) => {
    setSelected(id);
    const found = options.find((o) => o.id === id);
    if (found) onApply(found.params);
  };

  const commitSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const preset = saveViewPreset(kind, trimmed, currentParams);
    setCustoms(readViewPresets().filter((p) => p.kind === kind));
    setSelected(preset.id);
    setSaving(false);
    setName("");
  };

  const removeSelected = () => {
    if (!customs.some((p) => p.id === selected)) return;
    deleteViewPreset(selected);
    setCustoms(readViewPresets().filter((p) => p.kind === kind));
    setSelected("");
  };

  return (
    <div className="preset-bar">
      <label className="preset-bar__label">
        <span>{t("presets.views")}</span>
        <select
          className="en-select"
          aria-label={t("presets.views")}
          value={selected}
          onChange={(e) => apply(e.target.value)}
        >
          <option value="">{t("presets.views")}</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {saving ? (
        <>
          <input
            type="text"
            className="field-input preset-bar__name"
            placeholder={t("presets.namePlaceholder")}
            aria-label={t("presets.namePlaceholder")}
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitSave();
              if (e.key === "Escape") setSaving(false);
            }}
          />
          <button type="button" className="btn btn--sm btn--primary" disabled={!name.trim()} onClick={commitSave}>
            {t("presets.save")}
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setSaving(false)}>
            {t("presets.cancel")}
          </button>
        </>
      ) : (
        <button type="button" className="btn btn--sm btn--ghost" onClick={() => setSaving(true)}>
          {t("presets.save")}
        </button>
      )}
      {customs.some((p) => p.id === selected) ? (
        <button type="button" className="btn btn--sm btn--ghost" onClick={removeSelected}>
          {t("presets.delete")}
        </button>
      ) : null}
    </div>
  );
}

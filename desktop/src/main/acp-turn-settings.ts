// GRIDA-SEC-004 — chosen options belong to an input. A saved access choice
// is never evidence of permission to elevate a different live session.
import {
  AcpAccessMode,
  AcpSettings,
  type AcpAgent,
  type AcpModels,
} from "../acp-contract";
import { ClientError } from "./acp-client";

type Selection = AcpSettings.Selection;
type Option = AcpModels["options"][number];
type Key = AcpSettings.Key;
const dependent = ["effort", "speed", "ultracode"] as const;

export namespace AcpTurnSettings {
  function validString(value: unknown): value is string {
    return (
      typeof value === "string" &&
      value.length <= 512 &&
      !!value.trim() &&
      !/[\p{Cc}]/u.test(value)
    );
  }

  export function valid(settings: Selection | undefined, agent: AcpAgent) {
    if (settings === undefined) return true;
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      return false;
    const { inherited, beforePlan } = settings;
    if (
      beforePlan !== undefined &&
      beforePlan !== "auto" &&
      beforePlan !== "acceptEdits"
    )
      return false;
    if (
      inherited !== undefined &&
      (!Array.isArray(inherited) ||
        inherited.length > dependent.length ||
        !inherited.every((key) => dependent.includes(key)))
    )
      return false;
    return AcpSettings.keys.every((key) => {
      const option = settings[key];
      return (
        option === undefined ||
        (!!option &&
          validString(option.id) &&
          validString(option.name) &&
          option.name.length <= 256 &&
          (option.description === undefined ||
            validString(option.description)) &&
          (key !== "mode" || !!AcpAccessMode.kind(agent, option.id)))
      );
    });
  }

  export function capture(
    snapshot: AcpSettings.Snapshot,
    beforePlan?: Selection["beforePlan"]
  ): Selection {
    const result: Selection = {};
    for (const key of AcpSettings.keys) {
      const picker = snapshot[AcpSettings.field(key)];
      const current = picker?.options.find(
        (option) => option.id === picker.selected
      );
      if (current) result[key] = current;
    }
    if (beforePlan && result.mode?.id === "plan")
      result.beforePlan = beforePlan;
    return result;
  }

  export function change(
    previous: Selection,
    type: Key,
    selected: Option
  ): Selection {
    const next = { ...previous, [type]: selected };
    if (type === "model" && previous.model?.id !== selected.id) {
      next.inherited = dependent.filter((key) => !!previous[key]);
    } else if (previous.inherited) {
      next.inherited = previous.inherited.filter((key) => key !== type);
    }
    if (type === "mode") {
      const prior = previous.mode?.id;
      next.beforePlan =
        selected.id === "plan" && (prior === "auto" || prior === "acceptEdits")
          ? prior
          : undefined;
    }
    return next;
  }

  /** A queue row may have been read back from disk. Identity alone can't
   * tell whether it also represents the user's most recent choices. */
  export function same(a: Selection, b: Selection) {
    return (
      a === b ||
      (a.beforePlan === b.beforePlan &&
        AcpSettings.keys.every((key) => a[key]?.id === b[key]?.id) &&
        (!a.mode || !b.mode || modeKey(a.mode) === modeKey(b.mode)))
    );
  }

  export function plan(settings?: Selection) {
    return settings?.plan?.id === "plan" || settings?.mode?.id === "plan";
  }

  export function modeKey(option: Option) {
    return JSON.stringify([option.id, option.name, option.description]);
  }

  function offered(snapshot: AcpSettings.Snapshot, key: Key, option: Option) {
    const picker = snapshot[AcpSettings.field(key)];
    return picker?.options.some(
      (live) =>
        live.id === option.id &&
        (key !== "mode" || modeKey(live) === modeKey(option))
    );
  }

  /** Only reconcile unsent preferences. A submitted row always goes
   * through apply with its original selection, even after a restart. */
  export function draft(
    saved: Selection | undefined,
    live: AcpSettings.Snapshot,
    agent: AcpAgent,
    reviewed: ReadonlySet<string>
  ) {
    if (!saved) return;
    const result = { ...saved };
    const { mode } = saved;
    if (
      mode &&
      AcpAccessMode.kind(agent, mode.id) !== "standard" &&
      live.mode?.selected !== mode.id &&
      !reviewed.has(modeKey(mode))
    )
      result.mode = undefined;
    if (!live.models?.options.length) return result;
    // Never silently drop a restriction. A missing access or Plan choice
    // is checked against the actual session at handoff.
    const current = capture(live);
    result.mode ??= current.mode;
    result.plan ??= current.plan;
    if (!result.model || !offered(live, "model", result.model))
      result.model = current.model;
    // Dependent controls may only reappear after switching models.
    if (result.model?.id === current.model?.id) {
      for (const key of dependent) {
        const choice = result[key];
        if (!choice || !offered(live, key, choice)) result[key] = current[key];
      }
    }
    return result;
  }

  /** Project the next choices onto fresh adapter catalogs without changing
   * the permissions or context of a turn that's already running. */
  export function project(
    snapshot: AcpSettings.Snapshot,
    selection?: Selection
  ) {
    if (!selection) return snapshot;
    const result = { ...snapshot };
    for (const key of AcpSettings.keys) {
      const option = selection[key];
      const field = AcpSettings.field(key);
      const picker = snapshot[field];
      if (
        picker &&
        option &&
        picker.selected !== option.id &&
        offered(snapshot, key, option)
      )
        result[field] = { ...picker, selected: option.id };
    }
    return result;
  }

  /** setConfigOption returns a new catalog. Re-read it after every step,
   * especially after changing models. Never silently replace an explicit
   * choice or execute a request with a changed permission profile. */
  export async function apply(
    selection: Selection,
    agent: AcpAgent,
    reviewed: ReadonlySet<string>,
    read: () => AcpSettings.Snapshot | undefined,
    select: (key: Key, option: Option) => Promise<void>
  ) {
    const check = (key: Key) => {
      const option = selection[key];
      if (!option) return;
      const live = read();
      if (!live) throw new ClientError("The session changed.");
      if (!offered(live, key, option)) {
        if (selection.inherited?.some((item) => item === key)) return;
        throw new ClientError(
          key === "mode"
            ? "The permission option changed. Review it before sending."
            : "The agent no longer offers " +
                option.name +
                ". Check the message settings."
        );
      }
      if (live[AcpSettings.field(key)]?.selected === option.id) return;
      if (
        key === "mode" &&
        AcpAccessMode.kind(agent, option.id) !== "standard" &&
        !reviewed.has(modeKey(option))
      ) {
        throw new ClientError(
          "Confirm " + option.name + " again before sending or resuming."
        );
      }
      return option;
    };
    for (const key of AcpSettings.keys) {
      const option = check(key);
      if (option) await select(key, option);
    }
    if (AcpSettings.keys.some((key) => !!check(key)))
      throw new ClientError(
        "The agent changed these settings. Check them before sending."
      );
  }
}

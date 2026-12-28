import {
  AcpAccessMode,
  AcpSettings,
  type AcpAction,
  type AcpAgent,
  type AcpHomeChoices,
  type AcpHomePreview,
  type AcpView,
} from "@/lib/agent-chat/acp-contract";

/** A new chat has no live session yet. The untouched preview belongs to the
 * provider. Stage only choices the user actually changed for this destination. */
export class HomeLocalSettings {
  constructor(
    readonly agent: AcpAgent,
    preview: AcpHomePreview
  ) {
    const options = preview.mode?.options.filter(({ id }) => {
      const kind = AcpAccessMode.kind(agent, id);
      return kind === "standard" || kind === "full_access";
    });
    const mode =
      preview.mode && options?.some(({ id }) => id === preview.mode?.selected)
        ? { ...preview.mode, options }
        : undefined;
    this.preview = { ...preview, mode };
    for (const key of AcpSettings.keys) {
      if (AcpSettings.isToggle(key) && AcpSettings.toggles[key].agent !== agent)
        delete this.preview[key];
    }
  }

  readonly preview: AcpHomePreview;

  select(
    state: HomeLocalSettings.Selection,
    action: AcpAction
  ): HomeLocalSettings.Selection {
    if (!AcpSettings.isAction(action)) return state;
    if (
      action.type === "mode" &&
      (action.agent !== this.agent ||
        action.profile ||
        !AcpAccessMode.home(this.agent, action.id, action.confirmed))
    )
      return state;
    const { type, id } = action;
    const key = AcpSettings.field(type);
    const offered = this.preview[key];
    if (!offered?.options.some((option) => option.id === id)) return state;
    if (state[key]?.selected === id) return state;
    const previous = state.mode?.selected;
    const beforePlan =
      type !== "mode"
        ? state.beforePlan
        : id === "plan" && (previous === "acceptEdits" || previous === "auto")
          ? previous
          : undefined;
    return {
      ...state,
      [key]: { ...offered, selected: id },
      beforePlan,
      confirmedMode:
        action.type === "mode"
          ? action.confirmed
            ? id
            : undefined
          : state.confirmedMode,
    };
  }

  choices(selection: HomeLocalSettings.Selection): AcpHomeChoices | undefined {
    const choices: AcpHomeChoices = {};
    for (const type of AcpSettings.keys) {
      const key = AcpSettings.field(type);
      const id = selection[key]?.selected;
      const offered = this.preview[key];
      if (
        !id ||
        !offered ||
        id === offered.selected ||
        !offered.options.some((option) => option.id === id)
      )
        continue;
      if (type === "mode") {
        const confirmed = selection.confirmedMode === id;
        if (!AcpAccessMode.home(this.agent, id, confirmed))
          throw new Error("Review your access choice before sending.");
        choices.mode = confirmed ? { id, confirmed: true } : id;
      } else if (AcpSettings.isToggle(type)) {
        const toggle = AcpSettings.toggles[type];
        if (id !== toggle.on && id !== toggle.off)
          throw new Error("Review your choices before sending.");
        choices[type] = id === toggle.on;
      } else choices[type] = id;
    }
    return Object.keys(choices).length ? choices : undefined;
  }
}

export namespace HomeLocalSettings {
  export type Selection = AcpHomePreview &
    Pick<AcpView, "beforePlan"> & {
      confirmedMode?: string;
    };
}

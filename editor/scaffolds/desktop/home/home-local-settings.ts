import {
  AcpAccessMode,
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
    this.preview = {
      ...preview,
      mode,
      plan: agent === "codex" ? preview.plan : undefined,
      ultracode: agent === "claude" ? preview.ultracode : undefined,
    };
  }

  readonly preview: AcpHomePreview;

  select(
    state: HomeLocalSettings.Selection,
    action: AcpAction
  ): HomeLocalSettings.Selection {
    switch (action.type) {
      case "mode":
        if (
          action.agent !== this.agent ||
          action.profile ||
          !AcpAccessMode.home(this.agent, action.id, action.confirmed)
        )
          return state;
        break;
      case "model":
      case "speed":
      case "effort":
      case "plan":
      case "ultracode":
        break;
      default:
        return state;
    }
    const { type, id } = action;
    const key = type === "model" ? "models" : type;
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
    for (const key of [
      "models",
      "effort",
      "speed",
      "mode",
      "plan",
      "ultracode",
    ] as const) {
      const id = selection[key]?.selected;
      const offered = this.preview[key];
      if (
        !id ||
        !offered ||
        id === offered.selected ||
        !offered.options.some((option) => option.id === id)
      )
        continue;
      if (key === "mode") {
        const confirmed = selection.confirmedMode === id;
        if (!AcpAccessMode.home(this.agent, id, confirmed))
          throw new Error("Review your access choice before sending.");
        choices.mode = confirmed ? { id, confirmed: true } : id;
      } else if (key === "plan") choices.plan = id === "plan";
      else if (key === "ultracode") choices.ultracode = id === "on";
      else choices[key === "models" ? "model" : key] = id;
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

// GRIDA-SEC-004 / GRIDA-SEC-007 — admit commands and their skills together.
import { PythonCommand } from "../../python/command";
import { withCompatibleFx } from "../../python/product/fx";
import { FilmCommand } from "./film-command";
import { FxExtension } from "./fx-extension";
import type { NativeCommandRuntime } from "./native-command-runtime";

type Command = NativeCommandRuntime.Command;
type FilmHost = Parameters<typeof FilmCommand.resolve>[0];

export function desktopCommands(resources: string, filmHost?: FilmHost) {
  // Pin the installed sources once. The private copy is verified on every launch.
  let resolved: Promise<Command[]> | undefined;
  return () => (resolved ??= resolve());

  async function resolve() {
    const [fx, python, film] = await Promise.all([
      FxExtension.command(resources).catch((error) => {
        console.warn("[grida] FX command is unavailable.", error);
        return undefined;
      }),
      PythonCommand.resolve(resources),
      FilmCommand.resolve(filmHost),
    ]);
    const commands: Command[] = [];
    if (fx) commands.push({ ...fx, bundledSkill: fx.extension });
    if (python) commands.push(withCompatibleFx(python, fx?.version));
    if (film) commands.push(film);
    return commands;
  }
}

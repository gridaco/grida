import { GridaMark } from "@grida/react-icons/logos";

export default function Index() {
  return (
    <main className="flex flex-col h-screen w-full items-center justify-center gap-4">
      <GridaMark />
      <p className="text-muted-foreground text-xs">
        This site is hosted with grida
      </p>
    </main>
  );
}

import { GridaMark } from "@grida/react-icons/logos";

export function PoweredByGridaWaterMark() {
  return (
    <div className="flex items-center">
      <span className="text-xs text-foreground">Powered by</span>
      <span className="ml-2">
        <GridaMark size={15} />
      </span>
    </div>
  );
}

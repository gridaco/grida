import { ArrowRightIcon } from "lucide-react";
import { Suspense } from "react";
import { FeaturedExamples } from "./featured-examples";
import ExampleCard from "./example-card";

export default function ExamplesSection() {
  return (
    <section
      id="examples"
      aria-labelledby="examples-heading"
      className="mx-auto max-w-[1280px] px-6 pt-10 text-[#181818] md:px-10"
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2
            id="examples-heading"
            className="text-[clamp(2.5rem,5.2vw,4rem)] leading-[1.04] font-medium tracking-[-0.055em]"
          >
            Made with Grida
          </h2>
          <p className="mt-4 text-lg leading-relaxed tracking-[-0.015em] text-muted-foreground md:text-xl">
            Every film is a project you can edit.
          </p>
        </div>
        <a
          href={FeaturedExamples.href}
          className="inline-flex items-center gap-2 py-1 text-sm font-medium underline-offset-4 hover:underline"
        >
          Explore all examples
          <ArrowRightIcon aria-hidden="true" className="size-4" />
        </a>
      </div>
      <Suspense fallback={null}>
        <ExampleGrid />
      </Suspense>
    </section>
  );
}

async function ExampleGrid() {
  const cards = await FeaturedExamples.get();
  if (!cards.length) return null;
  return (
    <ul className="mt-8 grid gap-x-6 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((card) => (
        <li key={card.href} className="min-w-0 sm:max-lg:first:col-span-full">
          <ExampleCard {...card} />
        </li>
      ))}
    </ul>
  );
}

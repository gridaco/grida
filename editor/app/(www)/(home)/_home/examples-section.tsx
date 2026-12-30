import { ArrowRightIcon } from "lucide-react";
import { Suspense } from "react";
import { FeaturedExamples } from "./featured-examples";
import ExampleCard from "./example-card";

export default function ExamplesSection() {
  return (
    <section
      id="examples"
      aria-labelledby="examples-heading"
      className="mx-auto max-w-[1280px] scroll-mt-12 px-6 pt-8 pb-10 text-[#181818] md:scroll-mt-8 md:px-10 md:pt-20 md:pb-16"
    >
      <h2
        id="examples-heading"
        className="text-center text-[clamp(2.25rem,4.2vw,3.5rem)] leading-[1.06] font-medium tracking-[-0.055em]"
      >
        Made with Grida.
      </h2>
      <Suspense fallback={null}>
        <ExampleGrid />
      </Suspense>
      <div className="mt-6 text-center">
        <a
          href={FeaturedExamples.href}
          className="group inline-flex items-center gap-2 py-2 text-sm font-medium hover:text-muted-foreground"
        >
          Explore all examples
          <ArrowRightIcon
            aria-hidden="true"
            className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-1"
          />
        </a>
      </div>
    </section>
  );
}

async function ExampleGrid() {
  const cards = await FeaturedExamples.get();
  if (!cards.length) return null;
  // Pair the projects. An odd selection opens with one lead and two stacked films.
  const lead = cards.length >= 3 && cards.length % 2 === 1;
  return (
    <ul className="mt-8 grid grid-cols-2 gap-3 md:mt-12 md:grid-cols-6 md:gap-4">
      {cards.map((card, index) => (
        <li
          key={card.href}
          className={
            lead && index === 0
              ? "col-span-full min-w-0 md:col-span-4 md:row-span-2"
              : lead && index < 3
                ? "min-w-0 md:col-span-2"
                : "min-w-0 only:col-span-full md:col-span-3"
          }
        >
          <ExampleCard {...card} />
        </li>
      ))}
    </ul>
  );
}

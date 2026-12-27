"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import {
  AlibabaCloudLogo,
  BlackForestLabsLogo,
  ByteDanceLogo,
  GoogleLogo,
  OpenAILogo,
  RecraftLogo,
  TripoLogo,
} from "@grida/react-icons/logos";
import { SiteAssets } from "@/www/assets";
import { sitemap } from "@/www/data/sitemap";
import styles from "./gallery.module.css";
import { CoverFlowCarousel } from "./cover-flow-carousel";
import { GalleryFilms } from "./gallery-films";

// The latest of each lab's line on /ai/models. The artwork is illustrative: it is
// not a record of what the named model made.
const models = [
  {
    name: "GPT Image 2.6",
    lab: "OpenAI",
    Logo: OpenAILogo,
    image: "/www/2026-10/models-horses-bw-v1.webp",
    alt: "A black-and-white photograph of two horses standing together in windswept coastal grassland",
  },
  {
    name: "Gemini Omni 1.2",
    lab: "Google",
    Logo: GoogleLogo,
    image: "/www/2026-10/model-videos/coastal-romance-vhs-v4-editorial.webp",
    video: SiteAssets.url("gateway/coast"),
    alt: "A fast-cut VHS romance montage of a young adult couple by the coast",
  },
  {
    name: "Recraft V4.1",
    lab: "Recraft",
    Logo: RecraftLogo,
    image: "/www/2026-10/models-koi.webp",
    alt: "Coral-red koi swimming through a midnight-blue illustrated pool",
  },
  {
    name: "FLUX 3 Image",
    lab: "Black Forest Labs",
    Logo: BlackForestLabsLogo,
    image: "/www/2026-10/models-social-gathering.webp",
    alt: "Four friends sharing drinks and smiling on a rooftop terrace",
  },
  {
    name: "Gemini Nano Banana 3",
    lab: "Google",
    Logo: GoogleLogo,
    image: "/www/2026-10/models-vinyl-player-v1.webp",
    alt: "An ivory upright vinyl record player with a black record on a neutral studio backdrop",
  },
  {
    name: "Wan 3.0",
    lab: "Alibaba",
    Logo: AlibabaCloudLogo,
    image: "/www/2026-10/model-videos/city-dance-3s.webp",
    video: "/www/2026-10/model-videos/city-dance-3s.mp4",
    alt: "A dancer performing a grounded street dance on a sunlit city boulevard",
  },
  {
    name: "Seedream 5.0 Pro",
    lab: "ByteDance",
    Logo: ByteDanceLogo,
    image: "/www/2026-10/models-portrait.webp",
    alt: "An artist with dark curly hair in the wind on a coastal headland",
  },
  {
    name: "Tripo P2",
    lab: "Tripo",
    Logo: TripoLogo,
    image: "/www/2026-10/models-tripo-nature-base-v1.webp",
    meshImage: "/www/2026-10/models-tripo-nature-mesh-full-v1.webp",
    alt: "A sandstone cabin and tree with a cutaway revealing polygon faces, edges and vertices beneath the textures",
  },
] as const;

/** React owns content; the controller owns scroll and gesture behavior. */
export default function Gallery() {
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const carousel = new CoverFlowCarousel(sectionRef.current!);
    const films = new GalleryFilms([
      ...sectionRef.current!.querySelectorAll("video"),
    ]);
    return () => {
      carousel.dispose();
      films.dispose();
    };
  }, []);

  return (
    <section
      ref={sectionRef}
      id="gallery"
      aria-labelledby="gallery-heading"
      className={styles.section}
      style={{ "--model-count": models.length } as CSSProperties}
      data-testid="ai-gateway-gallery"
    >
      <div className={styles.stage}>
        <div className={styles.intro}>
          <h2 id="gallery-heading" className={styles.heading}>
            Images, video, and 3D.
          </h2>
        </div>

        <div
          className={styles.viewport}
          role="region"
          aria-roledescription="carousel"
          aria-label="Models for images, video, and 3D"
          aria-describedby="gallery-controls-hint"
          tabIndex={0}
        >
          <div className={styles.ribbon}>
            {models.map((model) => {
              const { name, lab, Logo, image, alt } = model;
              return (
                <figure key={name} className={styles.exhibit}>
                  <button
                    type="button"
                    aria-label={`View ${name}`}
                    tabIndex={-1}
                    className={styles.artwork}
                  >
                    <div className={styles.artworkSurface}>
                      {"video" in model ? (
                        <video
                          src={model.video}
                          poster={image}
                          aria-label={alt}
                          muted
                          loop
                          playsInline
                          preload="none"
                          draggable={false}
                          className={`${styles.image} ${styles.video}`}
                        />
                      ) : (
                        <>
                          <Image
                            src={image}
                            alt={alt}
                            fill
                            sizes="(max-width: 900px) 80vw, 404px"
                            draggable={false}
                            className={styles.image}
                          />
                          {"meshImage" in model && (
                            <div
                              className={styles.meshReveal}
                              data-model-mesh
                              aria-hidden="true"
                            >
                              <Image
                                src={model.meshImage}
                                alt=""
                                fill
                                sizes="(max-width: 900px) 80vw, 404px"
                                draggable={false}
                                className={styles.image}
                              />
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </button>
                  <figcaption className={styles.caption}>
                    <h3 className={styles.modelName}>{name}</h3>
                    <span role="img" aria-label={lab} className={styles.logo}>
                      <Logo />
                    </span>
                  </figcaption>
                </figure>
              );
            })}
          </div>
        </div>
        <p id="gallery-controls-hint" className="sr-only">
          Click an image, scroll to explore, drag horizontally, or use the left
          and right arrow keys.
        </p>

        <div className={styles.afterword}>
          <Link href={sitemap.links.ai_models} className={styles.link}>
            Explore models
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}

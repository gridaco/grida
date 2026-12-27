import { SiteAssets } from "@/www/assets";
import styles from "./message-section.module.css";

const [tall, small, full] = [
  SiteAssets.url("home/again-tall"),
  SiteAssets.url("home/again-small"),
  SiteAssets.url("home/again"),
];

/** What we care about, said plainly, after the work has been seen. */
export default function MessageSection() {
  return (
    <section
      data-testid="home-message"
      className={styles.message}
      aria-labelledby="home-message-heading"
    >
      <picture>
        <source
          media="(max-width: 700px)"
          srcSet={tall}
          width={1280}
          height={1280}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={full}
          srcSet={`${small} 1440w, ${full} 2880w`}
          sizes="min(100vw, 1440px)"
          width={2880}
          height={1234}
          loading="lazy"
          draggable={false}
          alt="The same circle painted in black ink again and again. Some are lopsided, some are given up halfway, some are nearly there. One place is still empty"
        />
      </picture>
      <div className={styles.words}>
        <h2 id="home-message-heading">Again.</h2>
        <div>
          <p>
            There is no shortcut. Anyone who makes things knows the feeling. One
            more pass, one more take, almost.
          </p>
          <p>
            Some days it looks like the rest of the world is moving faster. You
            are not behind. Looking again, changing your mind, starting over.
            That is the work.
          </p>
          <p>
            We are engineers and artists. We make tools that get you to the next
            try sooner, and let you keep making things the way you love.
          </p>
        </div>
      </div>
    </section>
  );
}

const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");
const axios = require("axios");
const cheerio = require("cheerio");

const BASE = "https://7movies.mn";
const PORT = process.env.PORT || 7001;
const LANGUAGES = [
  { code: "hi", name: "Hindi" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "ml", name: "Malayalam" },
  { code: "kn", name: "Kannada" }
];

const cache = new Map();
const TTL = 10 * 60 * 1000;

const http = axios.create({
  baseURL: BASE,
  timeout: 20000,
  headers: { "User-Agent": "Mozilla/5.0" }
});

async function cached(key, fn) {
  const old = cache.get(key);
  if (old && Date.now() - old.time < TTL) return old.value;

  const value = await fn();
  cache.set(key, { time: Date.now(), value });
  return value;
}

async function discover(lang, type, page, sort = "newest") {
  const key = `discover:${lang}:${type}:${sort}:${page}`;

  return cached(key, async () => {
    const { data } = await http.get("/api/discover", {
      params: { lang, type, page, sort }
    });
    return data;
  });
}

async function getCatalog(lang, type, skip) {
  const pageSize = 20;

  if (lang !== "all") {
    const page = Math.floor(skip / pageSize) + 1;
    const data = await discover(lang, type, page, "newest");
    return (data.items || []).map(item => toMeta(item, lang));
  }

  const pagesNeeded = Math.floor((skip + pageSize - 1) / pageSize) + 1;

  const results = await Promise.all(
    LANGUAGES.map(async language => {
      const pages = await Promise.all(
        Array.from({ length: pagesNeeded }, (_, i) =>
          discover(language.code, type, i + 1, "newest")
        )
      );

      return pages.flatMap(data =>
        (data.items || []).map(item => ({
          item,
          language: language.code
        }))
      );
    })
  );

  const merged = new Map();

  for (const entries of results) {
    for (const entry of entries) {
      if (!merged.has(entry.item.id)) {
        merged.set(entry.item.id, entry);
      }
    }
  }

  return [...merged.values()]
    .sort((a, b) =>
      String(b.item.releaseDate || b.item.year || "").localeCompare(
        String(a.item.releaseDate || a.item.year || "")
      )
    )
    .slice(skip, skip + pageSize)
    .map(entry => toMeta(entry.item, entry.language));
}

function toMeta(item, language) {
  const type = item.mediaType === "tv" ? "series" : "movie";

  return {
    id: `7m:${type}:${item.id}`,
    type,
    name: item.title,
    poster: item.poster || undefined,
    background: item.backdrop || undefined,
    logo: item.logo || undefined,
    releaseInfo: item.year || undefined,
    imdbRating: item.rating ? String(item.rating) : undefined,
  };
}

function parseJsonLd($) {
  const results = [];

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).html());
      if (data && typeof data === "object") results.push(data);
    } catch {}
  });

  return results.find(item =>
    ["Movie", "TVSeries", "TVShow"].includes(item["@type"])
  );
}

function people(items) {
  if (!Array.isArray(items)) return [];
  return items.map(person => person.name).filter(Boolean);
}

function imageUrl(path, size = "original") {
  if (!path) return undefined;
  if (path.startsWith("http")) return path;
  return `https://image.tmdb.org/t/p/${size}${path}`;
}

function parseRuntime(value) {
  if (!value) return undefined;
  const match = value.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
  if (!match) return undefined;

  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  return String(hours * 60 + minutes);
}

async function getDetail(type, tmdbId) {
  const key = `detail:${type}:${tmdbId}`;

  return cached(key, async () => {
    const path = type === "movie"
      ? `/movie/${tmdbId}`
      : `/tv/${tmdbId}`;

    const { data: html } = await http.get(path);
    const $ = cheerio.load(html);
    const ld = parseJsonLd($);

    if (!ld) throw new Error("Structured metadata not found");

    return { ld, $ };
  });
}

async function getEpisodes(tmdbId, seasonNumber) {
  const key = `season:${tmdbId}:${seasonNumber}`;

  return cached(key, async () => {
    const { data } = await http.get(
      `/api/tv/${tmdbId}/season/${seasonNumber}`
    );
    return data.episodes || [];
  });
}

async function getSeriesVideos(tmdbId, ld, $) {
  const seasonCount = Number(ld.numberOfSeasons || 0);
  const videos = [];

  if (!seasonCount) return videos;

  const seasons = await Promise.all(
    Array.from({ length: seasonCount }, (_, i) =>
      getEpisodes(tmdbId, i + 1)
    )
  );

  seasons.forEach((episodes, index) => {
    const season = index + 1;

    episodes.forEach(ep => {
      videos.push({
        id: `7m:episode:${tmdbId}:${season}:${ep.episode_number}`,
        title: ep.name || `Episode ${ep.episode_number}`,
        season,
        episode: ep.episode_number,
        overview: ep.overview || undefined,
        released: ep.air_date
          ? new Date(ep.air_date).toISOString()
          : undefined,
        thumbnail: imageUrl(ep.still_path, "w780"),
        runtime: ep.runtime ? `${ep.runtime} min` : undefined
      });
    });
  });

  return videos;
}

async function getMeta(id) {
  const match = id.match(/^7m:(movie|series):(\d+)$/);
  if (!match) return null;

  const [, type, tmdbId] = match;
  const { ld, $ } = await getDetail(
    type === "movie" ? "movie" : "tv",
    tmdbId
  );

  const meta = {
    id,
    type,
    name: ld.name,
    description: ld.description || undefined,
    poster: ld.image || undefined,
    releaseInfo: ld.datePublished
      ? ld.datePublished.slice(0, 4)
      : undefined,
    genres: Array.isArray(ld.genre)
      ? ld.genre
      : ld.genre ? [ld.genre] : [],
    imdbRating: ld.aggregateRating?.ratingValue
      ? String(ld.aggregateRating.ratingValue)
      : undefined,
    director: type === "movie"
      ? people(ld.director)
      : undefined,
    cast: people(ld.actor),
    runtime: type === "movie"
      ? (parseRuntime(ld.duration) ? parseRuntime(ld.duration) + " min" : undefined)
      : undefined,
    trailers: ld.trailer?.embedUrl
      ? [{
          source: ld.trailer.embedUrl,
          type: "Trailer"
        }]
      : []
  };

  if (type === "series") {
    meta.videos = await getSeriesVideos(tmdbId, ld, $);
  }

  return meta;
}

const catalogs = [];

for (const language of LANGUAGES) {
  catalogs.push({
    type: "movie",
    id: `7m-${language.code}-movies`,
    name: `${language.name} Movies`,
    extra: [{ name: "skip", isRequired: false }]
  });

  catalogs.push({
    type: "series",
    id: `7m-${language.code}-tv`,
    name: `${language.name} TV`,
    extra: [{ name: "skip", isRequired: false }]
  });
}

catalogs.push(
  {
    type: "movie",
    id: "7m-indian-movies",
    name: "Indian Language Movies",
    extra: [{ name: "skip", isRequired: false }]
  },
  {
    type: "series",
    id: "7m-indian-tv",
    name: "Indian Language TV",
    extra: [{ name: "skip", isRequired: false }]
  }
);

const manifest = {
  id: "com.7movies.indian",
  version: "1.0.0",
  name: "7Movies",
  description: "7Movies Indian language movie and TV catalogues",
  resources: ["catalog", "meta"],
  types: ["movie", "series"],
  idPrefixes: ["7m:"],
  catalogs
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async args => {
  try {
    const catalog = catalogs.find(item => item.id === args.id);
    if (!catalog) return { metas: [] };

    const language = args.id === "7m-indian-movies" ||
      args.id === "7m-indian-tv"
      ? "all"
      : args.id.split("-")[1];

    const skip = Math.max(0, Number(args.extra?.skip || 0));

    const metas = await getCatalog(
      language,
      args.type === "series" ? "tv" : "movie",
      skip
    );

    return { metas };
  } catch (error) {
    console.error("Catalog error:", error.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async args => {
  try {
    const meta = await getMeta(args.id);
    return { meta };
  } catch (error) {
    console.error("Metadata error:", error.message);
    return { meta: null };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });

console.log(`7Movies addon listening on port ${PORT}`);

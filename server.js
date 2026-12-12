const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");
const axios = require("axios");
const cheerio = require("cheerio");

const fs = require("fs");
const envFile = ".env";
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*TMDB_API_KEY\s*=\s*(.*?)\s*$/);
    if (m && !process.env.TMDB_API_KEY) process.env.TMDB_API_KEY = m[1].replace(/^["']|["']$/g, "");
  }
}
const TMDB_API_KEY = process.env.TMDB_API_KEY || "";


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

const tmdbHttp = axios.create({
  baseURL: "https://api.themoviedb.org/3",
  timeout: 20000,
  params: { api_key: TMDB_API_KEY }
});

async function tmdbGet(path, params = {}) {
  if (!TMDB_API_KEY) throw new Error("TMDB_API_KEY is missing");
  const key = "tmdb:" + path + ":" + JSON.stringify(params);
  return cached(key, async () => {
    const { data } = await tmdbHttp.get(path, { params });
    return data;
  });
}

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
  const pagesNeeded = Math.floor((skip + pageSize - 1) / pageSize) + 1;
  const languages = lang === "all"
    ? LANGUAGES.map(x => x.code)
    : [lang];

  const results = await Promise.all(languages.map(async language => {
    const pages = Array.from({ length: pagesNeeded }, (_, i) => i + 1);

    const [sitePages, tmdbPages] = await Promise.all([
      Promise.all(pages.map(async page => {
        try {
          return await discover(language, type, page, "newest");
        } catch (e) {
          console.error("7Movies discovery error:", language, e.message);
          return { items: [] };
        }
      })),
      Promise.all(pages.map(async page => {
        try {
          const sort = type === "tv"
            ? "first_air_date.desc"
            : "primary_release_date.desc";
          return await tmdbGet("/discover/" + type, {
            with_original_language: language,
            sort_by: sort,
            page
          });
        } catch (e) {
          console.error("TMDB discovery error:", language, e.response?.status || e.message);
          return { results: [] };
        }
      }))
    ]);

    const entries = [];

    for (const data of sitePages) {
      for (const item of data.items || []) {
        entries.push({ item, language, source: "7movies" });
      }
    }

    for (const data of tmdbPages) {
      for (const item of data.results || []) {
        entries.push({
          item: {
            id: item.id,
            mediaType: type,
            title: item.name || item.title || item.original_name || item.original_title,
            poster: imageUrl(item.poster_path, "w500"),
            backdrop: imageUrl(item.backdrop_path, "w1280"),
            releaseDate: item.first_air_date || item.release_date || "",
            year: (item.first_air_date || item.release_date || "").slice(0, 4),
            rating: item.vote_average
          },
          language,
          source: "tmdb"
        });
      }
    }

    return entries;
  }));

  const merged = new Map();

  for (const entries of results) {
    for (const entry of entries) {
      const id = String(entry.item.id);
      const old = merged.get(id);
      if (!old || entry.source === "7movies") merged.set(id, entry);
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

async function getTmdbMeta(type, tmdbId, id) {
  const media = type === "movie" ? "movie" : "tv";
  const data = await tmdbGet("/" + media + "/" + tmdbId, {
    append_to_response: "credits,videos"
  });

  const meta = {
    id,
    type,
    name: data.name || data.title || data.original_name || data.original_title,
    description: data.overview || undefined,
    poster: imageUrl(data.poster_path),
    background: imageUrl(data.backdrop_path),
    releaseInfo: (data.first_air_date || data.release_date || "").slice(0, 4) || undefined,
    genres: (data.genres || []).map(x => x.name),
    imdbRating: data.vote_average ? String(data.vote_average) : undefined,
    cast: (data.credits?.cast || []).slice(0, 20).map(x => x.name),
    director: type === "movie"
      ? (data.credits?.crew || []).filter(x => x.job === "Director").map(x => x.name)
      : undefined,
    runtime: type === "movie" && data.runtime
      ? data.runtime + " min"
      : undefined,
    trailers: (data.videos?.results || [])
      .filter(x => x.site === "YouTube" && x.type === "Trailer")
      .slice(0, 3)
      .map(x => ({ source: x.key, type: "Trailer" })),
    videos: []
  };

  if (type === "series") {
    const seasons = (data.seasons || [])
      .filter(x => x.season_number > 0 && x.episode_count > 0);

    const seasonResults = await Promise.all(seasons.map(async season => {
      try {
        return await tmdbGet("/tv/" + tmdbId + "/season/" + season.season_number);
      } catch (e) {
        console.error("TMDB season error:", season.season_number, e.message);
        return { episodes: [] };
      }
    }));

    for (let i = 0; i < seasonResults.length; i++) {
      for (const ep of seasonResults[i].episodes || []) {
        meta.videos.push({
          id: "7m:episode:" + tmdbId + ":" + ep.season_number + ":" + ep.episode_number,
          title: ep.name || "Episode " + ep.episode_number,
          season: ep.season_number,
          episode: ep.episode_number,
          overview: ep.overview || undefined,
          released: ep.air_date ? new Date(ep.air_date).toISOString() : undefined,
          thumbnail: imageUrl(ep.still_path, "w780"),
          runtime: ep.runtime ? ep.runtime + " min" : undefined
        });
      }
    }
  }

  return meta;
}

async function getMeta(id) {
  const match = id.match(/^7m:(movie|series):(\d+)$/);
  if (!match) return null;

  const [, type, tmdbId] = match;

  try {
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
      releaseInfo: ld.datePublished ? ld.datePublished.slice(0, 4) : undefined,
      genres: Array.isArray(ld.genre) ? ld.genre : ld.genre ? [ld.genre] : [],
      imdbRating: ld.aggregateRating?.ratingValue
        ? String(ld.aggregateRating.ratingValue)
        : undefined,
      director: type === "movie" ? people(ld.director) : undefined,
      cast: people(ld.actor),
      runtime: type === "movie"
        ? (parseRuntime(ld.duration) ? parseRuntime(ld.duration) + " min" : undefined)
        : undefined,
      trailers: ld.trailer?.embedUrl
        ? [{ source: ld.trailer.embedUrl, type: "Trailer" }]
        : []
    };

    if (type === "series") {
      meta.videos = await getSeriesVideos(tmdbId, ld, $);
    }

    return meta;
  } catch (error) {
    console.log("Using TMDB metadata fallback for", tmdbId);
    return getTmdbMeta(type, tmdbId, id);
  }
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
  resources: ["catalog", "meta", "stream"],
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



const SOOTI_SOURCES = {
  provider: "httpstreaming",
  http4khdhub: true,
  httpHDHub4u: true,
  httpUHDMovies: true,
  httpMoviesDrive: true,
  httpMKVCinemas: true,
  httpMalluMv: true,
  httpCineDoze: true
};

const SOOTI_MIRRORS = [
  "https://sooti.click",
  "https://sooti.info",
  "https://sootiofortheweebs.midnightignite.me"
];

const SOOTI_QUALITY_MAP = [
  [/2160p|4k|uhd/i, "4K"],
  [/1080p|1080/i, "1080p"],
  [/720p|720/i, "720p"],
  [/480p|360p|480|360/i, "480p"]
];

function sootiQuality(stream) {
  const values = [
    stream.resolution,
    stream.quality,
    String(stream.name || "").split("\n").pop(),
    stream.title
  ];

  for (const value of values) {
    for (const [pattern, label] of SOOTI_QUALITY_MAP) {
      if (pattern.test(String(value || ""))) return label;
    }
  }
  return "SD";
}

function sootiProvider(stream) {
  const title = String(stream.title || "");
  if (title.includes("|")) {
    const part = title.split("|").pop().replace(/[^\w\s-]/g, "").trim();
    if (part && part.length < 25) return part;
  }

  const provider = String(stream.behaviorHints?.bingeGroup || "")
    .split("-").pop().toLowerCase();

  const names = {
    uhdmovies: "UHDMovies",
    moviesdrive: "MoviesDrive",
    mkvcinemas: "MKVCinemas",
    hdhub4u: "HDHub4u",
    "4khdhub": "4KHDHub",
    mallumv: "MalluMV",
    cinedoze: "CineDoze"
  };
  return names[provider] || provider;
}

function sootiSize(stream) {
  let size = stream.size;
  if (!size || ["null", "Unknown"].includes(String(size))) {
    const match = String(stream.title || "").match(/(?:💾\s*)?([\d.]+)\s*(GB|MB|TB)/i);
    if (match) size = `${match[1]} ${match[2].toUpperCase()}`;
  }
  return size ? String(size).trim().replace(/^(\d+\.?\d*)(GB|MB|TB)$/i, "$1 $2") : "";
}

function sootiFilename(stream) {
  return String(
    stream.behaviorHints?.filename ||
    stream.fullTitle ||
    String(stream.title || "").split("\n")[0]
  ).replace(/[🇬🇧🇮🇳🇺🇸💾🔗]/gu, "").trim();
}

function sootiBuildStreamUrl(url) {
  if (url.includes("|")) return url;
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
    Connection: "keep-alive"
  };
  return `${url}|${new URLSearchParams(headers).toString()}`;
}

async function sootiResolveUrl(url) {
  const started = Date.now();
  try {
    const response = await axios.get(url, {
      timeout: 20000,
      maxRedirects: 5,
      responseType: "stream",
      validateStatus: status => status >= 200 && status < 400,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"
      }
    });
    const finalUrl = response.request?.res?.responseUrl || url;
    response.data?.destroy();
    console.log(`[Sooti] URL resolved in ${((Date.now() - started) / 1000).toFixed(2)}s.`);
    return finalUrl;
  } catch (error) {
    console.error(`[Sooti] URL resolution failed: ${error.message}`);
    return null;
  }
}

async function scrapeSooti({ imdbId, type, season, episode }) {
  if (!imdbId || !["movie", "series"].includes(type)) return [];

  const config = {
    DebridServices: [SOOTI_SOURCES],
    Languages: [],
    Scrapers: [],
    IndexerScrapers: [],
    minSize: 0,
    maxSize: 200,
    ShowCatalog: false,
    DebridProvider: "httpstreaming"
  };

  const encodedConfig = encodeURIComponent(JSON.stringify(config));
  const path = type === "movie"
    ? `/stream/movie/${encodeURIComponent(imdbId)}.json`
    : `/stream/series/${encodeURIComponent(imdbId)}:${season}:${episode}.json`;

  for (const mirror of SOOTI_MIRRORS) {
    try {
      const started = Date.now();
      const response = await axios.get(`${mirror}/${encodedConfig}${path}`, {
        timeout: 25000,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
          Accept: "application/json"
        }
      });

      const streams = response.data?.streams;
      if (!Array.isArray(streams) || !streams.length) {
        console.log(`[Sooti] ${mirror}: empty/unexpected response. Status: ${response.status}; type: ${typeof response.data}; body:`, JSON.stringify(response.data).slice(0, 3000));
        continue;
      }

      console.log(`[Sooti] ${streams.length} raw streams in ${((Date.now() - started) / 1000).toFixed(2)}s.`);
      console.log("[Sooti] Raw stream sample:", JSON.stringify(streams.slice(0, 2), null, 2));
      console.log("[Sooti] Streams with direct URL:", streams.filter(x => x?.url).length);

      const results = await Promise.all(streams.filter(x => x?.url).map(async stream => {
        const resolvedUrl = await sootiResolveUrl(stream.url);
        return {
          name: "Sootio",
          title: sootiFilename(stream),
          url: resolvedUrl || sootiBuildStreamUrl(stream.url),
          quality: sootiQuality(stream),
          size: sootiSize(stream),
          source_provider: sootiProvider(stream),
          provider_id: "sooti"
        };
      }));

      if (results.length) {
        console.log(`[Sooti] Found ${results.length} streams using ${mirror}.`);
        return results;
      }
    } catch (error) {
      console.error(`[Sooti] Mirror ${mirror} failed: ${error.message}`);
    }
  }

  return [];
}

builder.defineStreamHandler(async args => {
  try {
    const id = String(args.id || "");
    const movie = id.match(/^7m:movie:(\d+)$/);
    const episode = id.match(/^7m:episode:(\d+):(\d+):(\d+)$/);

    let embedUrl;

    if (movie) {
      embedUrl = `https://embed.vidrift.net/embed/movie/${movie[1]}`;
    } else if (episode) {
      embedUrl = `https://embed.vidrift.net/embed/tv/${episode[1]}/${episode[2]}/${episode[3]}`;
    } else {
      return { streams: [] };
    }

    console.log("[VidRift] Playback:", embedUrl);

    return {
      streams: [{
        name: "VidRift",
        title: "Play with VidRift",
        externalUrl: embedUrl
      }]
    };
  } catch (error) {
    console.error("[VidRift] Stream handler error:", error.message);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });

console.log(`7Movies addon listening on port ${PORT}`);

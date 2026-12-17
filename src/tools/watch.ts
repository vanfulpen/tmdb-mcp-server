/**
 * Watchlist tools: compact search and "where to watch" lookups,
 * returned as JSON for apps that keep a streaming watchlist.
 */

import { z } from "zod";
import { TMDBClient } from "../utils/tmdb-client.js";

const Region = z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional()
    .default("NL")
    .describe("ISO 3166-1 country code for availability and age ratings (default NL)");

export const SearchTitlesSchema = z.object({
    query: z.string().min(1).max(200).describe("Film or series title to search for"),
    year: z.number().int().min(1870).max(2100).optional().describe("Release year, if known"),
    type: z.enum(["any", "movie", "tv"]).optional().default("any"),
});

export const searchTitlesTool = {
    name: "search_titles",
    description:
        "Search films and TV series in one call. Returns up to 8 compact JSON results: tmdbId, type (movie|tv), title, year, overview, tmdbRating, popularity.",
    inputSchema: {
        type: "object",
        properties: {
            query: { type: "string", description: "Film or series title to search for" },
            year: { type: "number", description: "Release year, if known" },
            type: { type: "string", enum: ["any", "movie", "tv"], description: "Limit to films or series (default any)" },
        },
        required: ["query"],
    },
};

export const GetWatchInfoSchema = z.object({
    type: z.enum(["movie", "tv"]).describe("movie or tv"),
    tmdb_id: z.number().int().positive().describe("TMDB id from search_titles"),
    region: Region,
});

export const getWatchInfoTool = {
    name: "get_watch_info",
    description:
        "Everything a watchlist needs for one film or series in one call: where it streams in the region (subscription, free, rent, buy; data by JustWatch), IMDb id and link, runtime, genres, overview, age rating, TMDB rating, number of seasons, next episode or season date, and theatrical/digital release dates for films.",
    inputSchema: {
        type: "object",
        properties: {
            type: { type: "string", enum: ["movie", "tv"] },
            tmdb_id: { type: "number", description: "TMDB id from search_titles" },
            region: { type: "string", description: "Country code, default NL" },
        },
        required: ["type", "tmdb_id"],
    },
};

const year = (d?: string) => (d && /^\d{4}/.test(d) ? Number(d.slice(0, 4)) : null);

export async function handleSearchTitles(
    args: z.infer<typeof SearchTitlesSchema>,
    tmdb: TMDBClient
): Promise<string> {
    const a = SearchTitlesSchema.parse(args);
    const types = a.type === "any" ? ["movie", "tv"] : [a.type];
    const lists = await Promise.all(
        types.map((t) => {
            const p: Record<string, string> = { query: a.query, include_adult: "false" };
            if (a.year) p[t === "movie" ? "year" : "first_air_date_year"] = String(a.year);
            return tmdb.request<any>(`/search/${t}`, p).then((r) =>
                (r.results || []).map((x: any) => ({
                    tmdbId: x.id,
                    type: t,
                    title: t === "movie" ? x.title : x.name,
                    originalTitle: t === "movie" ? x.original_title : x.original_name,
                    year: year(t === "movie" ? x.release_date : x.first_air_date),
                    overview: (x.overview || "").slice(0, 300),
                    tmdbRating: x.vote_count > 0 ? Math.round(x.vote_average * 10) / 10 : null,
                    votes: x.vote_count || 0,
                    popularity: Math.round(x.popularity || 0),
                }))
            );
        })
    );
    const results = lists
        .flat()
        .sort((x, y) => y.popularity - x.popularity)
        .slice(0, 8);
    return JSON.stringify({ results });
}

const KIND: Record<string, string> = { flatrate: "subscription", free: "free", ads: "free", rent: "rent", buy: "buy" };

export async function handleGetWatchInfo(
    args: z.infer<typeof GetWatchInfoSchema>,
    tmdb: TMDBClient
): Promise<string> {
    const a = GetWatchInfoSchema.parse(args);
    const extra = a.type === "movie" ? "release_dates" : "content_ratings";
    const d = await tmdb.request<any>(`/${a.type}/${a.tmdb_id}`, {
        append_to_response: `watch/providers,external_ids,${extra}`,
    });

    const wp = d["watch/providers"]?.results?.[a.region] || null;
    const offers: { provider: string; providerId: number; kind: string }[] = [];
    if (wp) {
        for (const key of Object.keys(KIND)) {
            for (const p of wp[key] || []) {
                if (!offers.some((o) => o.providerId === p.provider_id && o.kind === KIND[key]))
                    offers.push({ provider: p.provider_name, providerId: p.provider_id, kind: KIND[key] });
            }
        }
    }

    const imdbId = d.external_ids?.imdb_id || d.imdb_id || null;
    let ageRating: string | null = null;
    let releases: { type: string; date: string }[] = [];
    if (a.type === "movie") {
        const names: Record<number, string> = { 1: "premiere", 2: "theatrical_limited", 3: "theatrical", 4: "digital", 5: "physical", 6: "tv" };
        const pick = (c: string) => (d.release_dates?.results || []).find((r: any) => r.iso_3166_1 === c);
        const reg = pick(a.region) || pick("US");
        for (const r of reg?.release_dates || []) {
            if (!ageRating && r.certification && pick(a.region) === reg) ageRating = r.certification;
            if (names[r.type] && r.release_date) releases.push({ type: names[r.type], date: String(r.release_date).slice(0, 10) });
        }
        releases.sort((x, y) => x.date.localeCompare(y.date));
    } else {
        const cr = (d.content_ratings?.results || []).find((r: any) => r.iso_3166_1 === a.region);
        ageRating = cr?.rating || null;
    }

    const ne = d.next_episode_to_air;
    const out = {
        tmdbId: d.id,
        type: a.type,
        title: a.type === "movie" ? d.title : d.name,
        year: year(a.type === "movie" ? d.release_date : d.first_air_date),
        status: d.status || null,
        overview: (d.overview || "").slice(0, 500),
        genres: (d.genres || []).map((g: any) => g.name),
        runtime: a.type === "movie" ? d.runtime || null : d.episode_run_time?.[0] || null,
        tmdbRating: d.vote_count > 0 ? Math.round(d.vote_average * 10) / 10 : null,
        imdbId,
        imdbUrl: imdbId ? `https://www.imdb.com/title/${imdbId}/` : null,
        ageRating,
        region: a.region,
        offers,
        watchLink: wp?.link || null,
        seasons: a.type === "tv" ? d.number_of_seasons ?? null : null,
        nextEpisode: ne ? { season: ne.season_number, episode: ne.episode_number, date: ne.air_date || null } : null,
        lastEpisodeDate: a.type === "tv" ? d.last_air_date || null : null,
        releases: a.type === "movie" ? releases : undefined,
        attribution: "Streaming availability data by JustWatch, via TMDB.",
    };
    return JSON.stringify(out);
}

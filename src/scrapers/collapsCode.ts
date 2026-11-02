export const COLLAPS_SCRAPER_VERSION = "1.0.0"

export const COLLAPS_SCRAPER_CODE = `/**
 * sloosh Scraper Engine - Collaps Scraper
 * Multiplatform ES5/ES6 scraper module for iOS, Android and Web.
 * Version: 1.0.0
 */
var SlooshCollapsScraper = (function() {
  function normalizeStreamUrl(str) {
    if (!str) return null;
    str = String(str).trim().replace(/\\\\\\//g, "/");
    if (str.startsWith("//")) str = "https:" + str;
    return str;
  }

  function extractOrderedVoices(audioObj) {
    if (!audioObj || !Array.isArray(audioObj.names)) return [];
    var result = [];
    for (var i = 0; i < audioObj.names.length; i++) {
      var name = String(audioObj.names[i] || "").trim();
      if (name.toLowerCase() === "delete") {
        name = "Перевод " + (i + 1);
      }
      name = name.replace(/\"/g, "'");
      if (name) result.push(name);
    }
    return result;
  }

  function extractSubtitles(ccArray) {
    if (!Array.isArray(ccArray)) return [];
    var result = [];
    for (var i = 0; i < ccArray.length; i++) {
      var sub = ccArray[i];
      var url = String(sub.url || sub.src || "").trim();
      if (!url) continue;
      if (url.startsWith("//")) url = "https:" + url;
      var label = String(sub.name || sub.label || "Русский").trim();
      var rawLang = String(sub.lang || sub.language || "").trim();
      var lower = label.toLowerCase();
      var language = rawLang || ((lower.includes("eng") || lower.includes("original")) ? "en" : "ru");
      result.push({ url: url, label: label, language: language });
    }
    return result;
  }

  function extractSeasonsJson(html) {
    var match = html.match(/\\bseasons\\s*:\\s*\\[/i);
    if (!match || match.index === undefined) return null;
    var startIndex = match.index + match[0].length - 1;
    var depth = 0;
    var isQuoted = false;
    var quoteChar = "";
    var isEscaped = false;
    for (var i = startIndex; i < html.length; i++) {
      var char = html[i];
      if (isEscaped) { isEscaped = false; continue; }
      if (char === "\\\\") { isEscaped = true; continue; }
      if (char === '"' || char === "'") {
        if (!isQuoted) { isQuoted = true; quoteChar = char; }
        else if (char === quoteChar) { isQuoted = false; }
        continue;
      }
      if (!isQuoted) {
        if (char === "[") depth++;
        else if (char === "]") {
          depth--;
          if (depth === 0) return html.slice(startIndex, i + 1);
        }
      }
    }
    return null;
  }

  function extractJsonObject(html, key) {
    var regex = new RegExp("\\\\b" + key + "\\\\s*:\\\\s*\\\\{", "i");
    var match = html.match(regex);
    if (!match || match.index === undefined) return null;
    var startIndex = match.index + match[0].length - 1;
    var depth = 0;
    var isQuoted = false;
    var quoteChar = "";
    var isEscaped = false;
    for (var i = startIndex; i < html.length; i++) {
      var char = html[i];
      if (isEscaped) { isEscaped = false; continue; }
      if (char === "\\\\") { isEscaped = true; continue; }
      if (char === '"' || char === "'") {
        if (!isQuoted) { isQuoted = true; quoteChar = char; }
        else if (char === quoteChar) { isQuoted = false; }
        continue;
      }
      if (!isQuoted) {
        if (char === "{") depth++;
        else if (char === "}") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(startIndex, i + 1));
            } catch (e) {
              return null;
            }
          }
        }
      }
    }
    return null;
  }

  function extractJsonArray(html, key) {
    var regex = new RegExp("\\\\b" + key + "\\\\s*:\\\\s*\\\\[", "i");
    var match = html.match(regex);
    if (!match || match.index === undefined) return null;
    var startIndex = match.index + match[0].length - 1;
    var depth = 0;
    var isQuoted = false;
    var quoteChar = "";
    var isEscaped = false;
    for (var i = startIndex; i < html.length; i++) {
      var char = html[i];
      if (isEscaped) { isEscaped = false; continue; }
      if (char === "\\\\") { isEscaped = true; continue; }
      if (char === '"' || char === "'") {
        if (!isQuoted) { isQuoted = true; quoteChar = char; }
        else if (char === quoteChar) { isQuoted = false; }
        continue;
      }
      if (!isQuoted) {
        if (char === "[") depth++;
        else if (char === "]") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(html.slice(startIndex, i + 1));
            } catch (e) {
              return null;
            }
          }
        }
      }
    }
    return null;
  }

  function parseSeries(seasonsJson, title) {
    try {
      var rawSeasons = JSON.parse(seasonsJson);
      if (!Array.isArray(rawSeasons)) return null;
      var collapsSeasons = [];
      for (var s = 0; s < rawSeasons.length; s++) {
        var seasonObj = rawSeasons[s];
        var seasonNum = parseInt(String(seasonObj.season || ""), 10);
        if (isNaN(seasonNum) || seasonNum <= 0 || !Array.isArray(seasonObj.episodes)) continue;
        var collapsEpisodes = [];
        for (var e = 0; e < seasonObj.episodes.length; e++) {
          var epObj = seasonObj.episodes[e];
          var episodeNum = parseInt(String(epObj.episode || ""), 10);
          if (isNaN(episodeNum)) continue;
          var hls = normalizeStreamUrl(epObj.hls);
          var dash = normalizeStreamUrl(epObj.dasha || epObj.dash);
          var primaryUrl = hls || dash || "";
          if (!primaryUrl) continue;
          var voices = extractOrderedVoices(epObj.audio);
          if (voices.length === 0) voices = ["Основной"];
          var subtitles = extractSubtitles(epObj.cc);
          collapsEpisodes.push({
            season: seasonNum,
            episode: episodeNum,
            title: episodeNum + " серия",
            playlist: {
              primaryUrl: primaryUrl,
              hlsUrl: hls,
              dashUrl: dash,
              voiceovers: voices,
              subtitles: subtitles
            }
          });
        }
        if (collapsEpisodes.length > 0) {
          collapsEpisodes.sort(function(a, b) { return a.episode - b.episode; });
          collapsSeasons.push({
            season: seasonNum,
            title: seasonNum + " сезон",
            episodes: collapsEpisodes
          });
        }
      }
      if (collapsSeasons.length === 0) return null;
      collapsSeasons.sort(function(a, b) { return a.season - b.season; });
      return {
        kind: "series",
        source: "collaps",
        title: title || "Сериал",
        headers: {
          "Referer": "https://kinokrad.my/",
          "Origin": "https://kinokrad.my",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        },
        seasons: collapsSeasons
      };
    } catch(err) {
      return null;
    }
  }

  function parseMovie(html, title) {
    try {
      var hlsMatch = html.match(/"hls"\\s*:\\s*"([^"]+)"/i);
      var dashMatch = html.match(/"dash"\\s*:\\s*"([^"]+)"/i) || html.match(/"dasha"\\s*:\\s*"([^"]+)"/i);
      var hls = hlsMatch ? normalizeStreamUrl(hlsMatch[1]) : null;
      var dash = dashMatch ? normalizeStreamUrl(dashMatch[1]) : null;
      var primaryUrl = hls || dash;
      if (!primaryUrl) return null;

      var voices = [];
      var audioObj = extractJsonObject(html, "audio");
      if (audioObj) voices = extractOrderedVoices(audioObj);
      if (voices.length === 0) voices = ["Основной"];

      var subtitles = [];
      var ccArray = extractJsonArray(html, "cc");
      if (ccArray) subtitles = extractSubtitles(ccArray);

      return {
        kind: "movie",
        source: "collaps",
        title: title || "Фильм",
        headers: {
          "Referer": "https://kinokrad.my/",
          "Origin": "https://kinokrad.my",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        },
        playlist: {
          primaryUrl: primaryUrl,
          hlsUrl: hls,
          dashUrl: dash,
          voiceovers: voices,
          subtitles: subtitles
        }
      };
    } catch(err) {
      return null;
    }
  }

  return {
    id: "collaps",
    version: "1.0.0",
    getEmbedUrls: function(params) {
      var urls = [];
      if (params && params.kpId && Number(params.kpId) > 0) {
        urls.push("https://api.luxembd.ws/embed/kp/" + params.kpId);
      }
      if (params && params.imdbId) {
        urls.push("https://api.luxembd.ws/embed/imdb/" + params.imdbId);
      }
      return {
        urls: urls,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          "Referer": "https://kinokrad.my/",
          "Origin": "https://kinokrad.my",
          "Accept": "text/html,application/xhtml+xml"
        }
      };
    },
    parse: function(html, params) {
      if (!html || typeof html !== "string") return null;
      params = params || {};
      var title = params.title || "Видео";
      var isTv = params.isTv;

      if (isTv === true) {
        var seasonsJson = extractSeasonsJson(html);
        if (seasonsJson) {
          var resSeries = parseSeries(seasonsJson, title);
          if (resSeries) return JSON.stringify(resSeries);
        }
      } else if (isTv === false) {
        var resMovie = parseMovie(html, title);
        if (resMovie) return JSON.stringify(resMovie);
      } else {
        var seasonsJsonMaybe = extractSeasonsJson(html);
        if (seasonsJsonMaybe) {
          var resSeriesMaybe = parseSeries(seasonsJsonMaybe, title);
          if (resSeriesMaybe) return JSON.stringify(resSeriesMaybe);
        }
        var resMovieMaybe = parseMovie(html, title);
        if (resMovieMaybe) return JSON.stringify(resMovieMaybe);
      }
      return null;
    }
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = SlooshCollapsScraper;
}
`

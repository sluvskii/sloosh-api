import { clearSearchCaches } from "../../src/search/cache"
import { clearVocabulary } from "../../src/search/vocabulary"
import { clearTmdbSubrequestCache } from "../../src/services/tmdb"

/** Every search test starts from a cold cache and empty observed-title dictionary. */
export function resetSearchState(): void {
  clearSearchCaches()
  clearVocabulary()
  clearTmdbSubrequestCache()
}

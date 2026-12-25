export interface CastMemberDto {
  id: number
  name: string
  originalName: string
  character: string
  photo: string | null
}

export interface CrewMemberDto {
  id: number
  name: string
  originalName: string
  role: string
  photo: string | null
}

export interface TrailerVideoDto {
  id: string
  name: string
  key: string
  site: string
  url: string
}

export interface CollectionPartDto {
  id: string
  title: string
  originalTitle: string
  overview: string
  poster: string | null
  backdrop: string | null
  year: number | null
  rating: number
  type: string
}

export interface MovieCollectionDto {
  id: number
  name: string
  overview: string
  poster: string | null
  backdrop: string | null
  parts: CollectionPartDto[]
}

export interface ProductionCompanyDto {
  id: number
  name: string
  logo: string | null
}

export interface NetworkDto {
  id: number
  name: string
  logo: string | null
}

export interface MediaDto {
  id: string
  title: string
  name?: string
  originalTitle?: string
  original_title?: string
  description?: string
  overview?: string
  type: "movie" | "tv"
  year?: number
  releaseDate?: string
  rating?: number
  ratings?: {
    kp?: number
    imdb?: number
    tmdb?: number
  }
  poster?: string
  posterUrl?: string
  poster_path?: string
  textlessPoster?: string | null
  textlessPosterUrl?: string | null
  backdrop?: string
  backdropUrl?: string
  backdrop_path?: string
  logo?: string | null
  genres?: Array<{ id: string | number; name: string }>
  countries?: string[]
  /** Upstream vote count; used by catalog sorting/filtering and exposed for clients. */
  voteCount?: number
  /** Upstream popularity; only meaningful inside a single upstream response. */
  popularity?: number
  /** Original language code (`ja` marks anime), when the upstream card carries it. */
  originalLanguage?: string
  /** Catalog metadata completeness, set by search responses (additive field). */
  metadata?: "complete" | "partial" | "insufficient"
  externalIds?: {
    kp?: number
    tmdb?: number
    imdb?: string
  }
  ids?: {
    kp?: number
    tmdb?: number
    imdb?: string
  }
}

export interface MediaDetailsDto extends MediaDto {
  duration?: number
  countries?: string[]
  logo?: string | null
  cast?: CastMemberDto[]
  directors?: CrewMemberDto[]
  writers?: CrewMemberDto[]
  crew?: CrewMemberDto[]
  trailers?: TrailerVideoDto[]
  collection?: MovieCollectionDto | null
  productionCompanies?: ProductionCompanyDto[]
  networks?: NetworkDto[]
  budget?: number
  revenue?: number
  ageRating?: string
  status?: string
  nextEpisodeToAir?: TvNextEpisodeDto | null
  seasons?: TvSeasonSummaryDto[]
  similar?: MediaDto[]
  backdrops?: string[]
  backdropFocusX?: number | null
  backdropFocusY?: number | null
  availableLogos?: MediaImageItemDto[]
  availablePosters?: MediaImageItemDto[]
  alloha?: {
    kpId: number | null
    imdbId: string | null
    iframeUrl: string | null
  }
}

export interface MediaImageItemDto {
  url: string
  filePath?: string
  width?: number
  height?: number
  aspectRatio?: number
  iso6391?: string | null
  voteAverage?: number
  voteCount?: number
}

export interface MediaImagesResponseDto {
  logos: MediaImageItemDto[]
  posters: MediaImageItemDto[]
  backdrops: MediaImageItemDto[]
}

export interface TvSeasonSummaryDto {
  id: number
  seasonNumber: number
  name: string
  episodeCount: number
  airDate?: string | null
  poster?: string | null
}

export interface TvNextEpisodeDto {
  id: number
  name: string
  overview: string
  airDate: string
  episodeNumber: number
  seasonNumber: number
}

export interface TvSeasonEpisodeDto {
  id: number
  name: string
  overview: string
  airDate: string
  episodeNumber: number
  seasonNumber: number
  stillPath: string | null
  voteAverage: number
  duration?: number
}

export interface TvSeasonDto {
  id: number
  name: string
  overview: string
  seasonNumber: number
  poster: string | null
  airDate: string | null
  episodes: TvSeasonEpisodeDto[]
}

export interface MediaResponse {
  results: MediaDto[]
  page: number
  total_pages: number
  total_results: number
  items?: MediaDto[]
  pages?: number
  total?: number
}

export interface CategoryItemDto {
  id: string
  name: string
  slug: string
  type: "movie" | "tv"
  backdrop: string | null
  tmdbId?: number
  logo?: string | null
}

export interface CategorySectionDto {
  section: string
  items: CategoryItemDto[]
}

export interface PersonDetailsDto {
  id: number
  name: string
  originalName?: string
  biography?: string
  birthday?: string
  deathday?: string | null
  placeOfBirth?: string
  photo?: string | null
  knownForDepartment?: string
  department?: string
  gender?: number
  filmography: MediaDto[]
  photos?: string[]
  awards?: string
  keyProjects?: string
  interestingFact?: string
}

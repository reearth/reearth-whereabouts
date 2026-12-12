// @reearth/whereabouts: Re:Earth Whereabouts' files asked as its API asks them, in a
// browser, a worker or Node, over HTTP range requests or from files on disk.
//
// connect() asks a catalog's collections by name. Under it, a collection is
// opened from its manifest (openManifest) and asked with the functions the
// Worker answers with (complete, nearby, postal, address, reverse,
// reverseArea), whose answers are credited with credits, withFile and
// poiCredits. This is what a published copy exports; the Worker and the tests
// read every module whole (@reearth/whereabouts/internal/*). Each value here (not
// the types) is in test/api.test.ts's list of the exports, so that one added
// or taken away is seen.

export { checkFormat, connect, credits, FORMATS, openManifest, poiCredits, withFile } from "./open.ts";
export type { Catalog, CatalogEntry, ConnectOptions, Credits, OpenedDataset, Whereabouts, WhereaboutsManifest } from "./open.ts";
export { complete } from "./complete.ts";
export type {
  CodeFile, CompleteOptions, Completed, Dataset, Labels, Line, ListedFile, Match, NearCover, NearEntry, NearFile, Place, PlaceAt, Point, Result, SoloFile,
} from "./complete.ts";
export { nearby } from "./nearby.ts";
export type { NearbyFile, NearbyOptions, NearbyPlace } from "./nearby.ts";
export { address, postal, reverse, reverseArea } from "./jp.ts";
export type {
  AddressAnswer, AddressOrder, AddressResult, AreaAnswer, AreaResult, Bbox, FileRefused, Geometry, GeometryOption, MunicipalityArea,
  PositionFrom, PostalAnswer, PostalResult, Refused, ReverseAnswer, ReverseArea, ReverseResult, Shape, TownAreas,
} from "./jp.ts";

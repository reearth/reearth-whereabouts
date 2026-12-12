// @reearth/whereabouts/route: walking and driving routes over Re:Earth
// Whereabouts' routing files, read over HTTP range requests or from files on
// disk, in a browser, a worker or Node: only the cells a search reaches are read.
//
//   import { openDrive, openWalk } from "@reearth/whereabouts/route";
//   const drive = await openDrive(`${base}/drive.mokuji`, { hierarchies: [`${base}/drive-ch2.mokuji`, `${base}/drive-ch2-local.mokuji`] });
//   const r = await drive.route([[139.7671, 35.6812], [139.6223, 35.4658]]);
//   // r.seconds, r.metres, r.geometry, r.instructions, r.attribution …
//   const walk = await openWalk(`${base}/walk.mokuji`);
//   await walk.route([[139.6989, 35.6915], [139.6917, 35.6896]]);
//
// This is what a published copy exports; the searches are in route/
// (route/open.ts and what it reads). Each value here (not the
// types) is in test/api.test.ts's list of the exports, so that one added or
// taken away is seen.

export { driveOver, instructions, openDrive, openHierarchy, openWalk, readCore, walkOver } from "./route/open.ts";
export type {
  CHCore, Direction, Drive, DriveOptions, FileSource, Instruction, InstructionStep, InstructionType, Junction, JunctionKind, LonLat,
  NoRoute, NoRouteReason, OpenDriveOptions, OpenedDrive, OpenWalkOptions, Phases, ReadStats, Route, RouteLeg, RouteRoad, RouteStats,
  RouteStep, Walk, WalkCorridor, WalkOptions, RoadRoute, CorridorDrive,
} from "./route/open.ts";
// Not DriveGraph, DriveCH or WalkGraph, the searches a Drive or Walk holds: they
// are in the .d.ts as its fields' types, but nothing outside needs to name them.

import { upload, scanUploads } from "@mutualzz/rest";
import { nsfwUploadCheck } from "@mutualzz/util/nsfwScan/uploadCheck";
import ProfileController from "@mutualzz/rest/controllers/@me/profile.controller.ts";
import SpaceProfileController from "@mutualzz/rest/controllers/@me/spaceProfile.controller.ts";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

router.get("/", createLimiter(60_000, 60), ProfileController.getMe);
router.put("/", createLimiter(60_000, 20), ProfileController.update);
router.get(
  "/versions",
  createLimiter(60_000, 30),
  ProfileController.getVersions,
);
router.delete(
  "/versions/:versionId",
  createLimiter(60_000, 30),
  ProfileController.deleteVersion,
);
router.get(
  "/spaces/:spaceId",
  createLimiter(60_000, 60),
  SpaceProfileController.getMine,
);
router.put(
  "/spaces/:spaceId",
  createLimiter(60_000, 20),
  SpaceProfileController.update,
);
router.get(
  "/spaces/:spaceId/versions",
  createLimiter(60_000, 30),
  SpaceProfileController.getVersions,
);
router.delete(
  "/spaces/:spaceId/versions/:versionId",
  createLimiter(60_000, 30),
  SpaceProfileController.deleteVersion,
);
router.post(
  "/assets",
  createLimiter(60_000, 20),
  upload.single("file"),
  scanUploads,
  nsfwUploadCheck("profile_asset"),
  ProfileController.uploadAsset,
);
router.get(
  "/music/search",
  createLimiter(60_000, 30),
  ProfileController.searchMusic,
);
router.get(
  "/link-title",
  createLimiter(60_000, 120),
  ProfileController.getLinkTitle,
);
router.get(
  "/music/artists/:artistId/tracks",
  createLimiter(60_000, 30),
  ProfileController.getMusicArtistTracks,
);
router.get(
  "/music/preview",
  createLimiter(60_000, 60),
  ProfileController.previewMusic,
);

export default router;

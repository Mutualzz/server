import { type APIClientVersions, HttpStatusCode } from "@mutualzz/types";
import { parseSemver } from "@mutualzz/util";
import type { Request, Response } from "express";

const minimumVersion = (version: string | undefined) =>
  version && parseSemver(version) ? version : null;

export default class ClientVersionsController {
  static get(_req: Request, res: Response) {
    const versions: APIClientVersions = {
      desktop: { minimum: minimumVersion(process.env.MIN_DESKTOP_VERSION) },
      desktopRust: {
        minimum: minimumVersion(process.env.MIN_DESKTOP_RUST_VERSION),
      },
      mobile: { minimum: minimumVersion(process.env.MIN_MOBILE_VERSION) },
    };

    res
      .set("Cache-Control", "no-store")
      .status(HttpStatusCode.Success)
      .json(versions);
  }
}

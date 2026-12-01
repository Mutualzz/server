import {
  GetObjectCommand,
  type GetObjectCommandOutput,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { bucketName, s3StreamClient } from "@mutualzz/util";
import { attachmentsGetParams } from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { logger } from "../Logger";

const PARTIAL_CONTENT = 206;
const NOT_MODIFIED = 304;
const PRECONDITION_FAILED = 412;
const RANGE_NOT_SATISFIABLE = 416;
const CACHE_CONTROL = "public, max-age=86400";
const STRONG_ETAG = /^"[^"]*"$/;
const SINGLE_BYTE_RANGE = /^bytes=(?:\d+-\d*|-\d+)$/;

const requestedRange = (req: Request) => {
  const range = req.headers.range;
  if (req.method !== "GET" || !range || !SINGLE_BYTE_RANGE.test(range))
    return {};

  const ifRange = req.headers["if-range"];
  if (ifRange === undefined) return { Range: range };
  if (typeof ifRange !== "string" || !STRONG_ETAG.test(ifRange)) return {};

  return { Range: range, IfMatch: ifRange };
};

const requestedEtag = (req: Request) =>
  req.headers["if-none-match"]?.replace(/W\/(?=")/g, "");

const storageStatus = (error: unknown) =>
  error instanceof S3ServiceException
    ? error.$metadata.httpStatusCode
    : undefined;

const fetchAttachment = async (
  req: Request,
  key: string,
  abortSignal: AbortSignal,
) => {
  const fetchObject = (range: { Range?: string; IfMatch?: string }) =>
    s3StreamClient.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
        IfNoneMatch: requestedEtag(req),
        ...range,
      }),
      { abortSignal },
    );

  const range = requestedRange(req);

  try {
    return await fetchObject(range);
  } catch (error) {
    if (!range.IfMatch || storageStatus(error) !== PRECONDITION_FAILED)
      throw error;

    return fetchObject({});
  }
};

export default class AttachmentsController {
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const { messageId, filename } = attachmentsGetParams.parse(req.params);

      const key = `attachments/${messageId}/${filename}`;

      const abortController = new AbortController();
      const abortRequest = () => abortController.abort();
      res.once("close", abortRequest);

      res.setHeader("Accept-Ranges", "bytes");

      let result: GetObjectCommandOutput;

      try {
        result = await fetchAttachment(req, key, abortController.signal);
        if (!(result.Body instanceof Readable)) throw new Error("Empty body");
      } catch (err) {
        if (abortController.signal.aborted) return;
        const status = storageStatus(err);
        if (status === NOT_MODIFIED) {
          const etag = (err as S3ServiceException).$response?.headers.etag;
          if (etag) res.setHeader("ETag", etag);
          res.setHeader("Cache-Control", CACHE_CONTROL);
          res.status(NOT_MODIFIED).end();
          return;
        }
        if (status === RANGE_NOT_SATISFIABLE) {
          res.status(RANGE_NOT_SATISFIABLE).end();
          return;
        }
        throw new HttpException(
          HttpStatusCode.NotFound,
          "Attachment not found",
        );
      } finally {
        res.off("close", abortRequest);
      }

      const body = result.Body;

      let clientLeft = false;
      res.once("close", () => {
        clientLeft = !res.writableFinished && !body.errored;
      });

      res.setHeader("Cache-Control", CACHE_CONTROL);
      if (result.ETag) res.setHeader("ETag", result.ETag);
      res.setHeader(
        "Content-Type",
        result.ContentType || "application/octet-stream",
      );
      if (result.ContentLength !== undefined)
        res.setHeader("Content-Length", result.ContentLength);
      if (result.ContentRange)
        res.setHeader("Content-Range", result.ContentRange);
      res.status(
        result.ContentRange ? PARTIAL_CONTENT : HttpStatusCode.Success,
      );

      if (req.method === "HEAD") {
        body.destroy();
        res.end();
        return;
      }

      try {
        await pipeline(body, res);
      } catch (err) {
        if (!clientLeft) logger.error(`Failed to stream ${key}`, err);
      }
    } catch (err) {
      next(err);
    }
  }
}

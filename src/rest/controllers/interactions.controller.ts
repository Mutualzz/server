import {
  HttpException,
  HttpStatusCode,
  MAX_MODAL_FIELDS,
  MAX_MODAL_FILES,
  modalFileField,
} from "@mutualzz/types";
import { sendChoices } from "@mutualzz/util/commandAutocomplete";
import { interactWithComponent } from "@mutualzz/util/componentInteractions";
import { openModal, submitModal } from "@mutualzz/util/interactionModals";
import {
  acknowledgeInteraction,
  deferReply,
  deleteReply,
  editReply,
  sendReply,
  updateSourceMessage,
} from "@mutualzz/util/interactionReplies";
import {
  validateAutocompleteChoices,
  validateSourceMessageUpdate,
  validateComponentInteraction,
  validateModal,
  validateModalParams,
  validateModalSubmission,
  validateInteractionParams,
  validateInteractionReply,
  validateInteractionReplyEdit,
  validateInteractionReplyParams,
  validateMessageParamsModify,
} from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

const readModalFiles = ({ files = {} }: Request) => {
  const filesByName = files as Record<string, Express.Multer.File[]>;
  const filesByField = Array.from(
    { length: MAX_MODAL_FIELDS },
    (_field, index) => filesByName[modalFileField(index)] ?? [],
  );
  if (filesByField.flat().length > MAX_MODAL_FILES)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `You can upload up to ${MAX_MODAL_FILES} files at once`,
    );

  return filesByField;
};

export default class InteractionsController {
  static async interactWithComponent(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { channelId, messageId } = validateMessageParamsModify.parse(
        req.params,
      );
      const { customId, values } = validateComponentInteraction.parse(req.body);

      const id = await interactWithComponent({
        user: req.user,
        channelId,
        messageId,
        customId,
        values,
      });

      res.status(HttpStatusCode.Created).json({ id });
    } catch (error) {
      next(error);
    }
  }

  static async reply(req: Request, res: Response, next: NextFunction) {
    try {
      const { token } = validateInteractionParams.parse(req.params);
      const reply = validateInteractionReply.parse(req.body);

      if (reply.deferred) {
        await deferReply(token, req.user);
        res.status(HttpStatusCode.Success).json({ deferred: true });
        return;
      }

      res
        .status(HttpStatusCode.Created)
        .json(await sendReply(token, req.user, reply));
    } catch (error) {
      next(error);
    }
  }

  static async editReply(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, messageId } = validateInteractionReplyParams.parse(
        req.params,
      );
      const changes = validateInteractionReplyEdit.parse(req.body);

      res
        .status(HttpStatusCode.Success)
        .json(await editReply(token, req.user, messageId, changes));
    } catch (error) {
      next(error);
    }
  }

  static async deleteReply(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, messageId } = validateInteractionReplyParams.parse(
        req.params,
      );

      await deleteReply(token, req.user, messageId);
      res.sendStatus(HttpStatusCode.NoContent);
    } catch (error) {
      next(error);
    }
  }

  static async updateSourceMessage(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { token } = validateInteractionParams.parse(req.params);
      const changes = validateSourceMessageUpdate.parse(req.body);

      if ("deferred" in changes) {
        await acknowledgeInteraction(token, req.user);
        res.status(HttpStatusCode.Success).json({ deferred: true });
        return;
      }

      res
        .status(HttpStatusCode.Success)
        .json(await updateSourceMessage(token, req.user, changes));
    } catch (error) {
      next(error);
    }
  }

  static async sendChoices(req: Request, res: Response, next: NextFunction) {
    try {
      const { token } = validateInteractionParams.parse(req.params);
      const { choices } = validateAutocompleteChoices.parse(req.body);

      await sendChoices(token, req.user, choices);
      res.status(HttpStatusCode.Success).json({ sent: true });
    } catch (error) {
      next(error);
    }
  }

  static async openModal(req: Request, res: Response, next: NextFunction) {
    try {
      const { token } = validateInteractionParams.parse(req.params);
      const modal = validateModal.parse(req.body);

      await openModal(token, req.user, modal);
      res.status(HttpStatusCode.Success).json({ opened: true });
    } catch (error) {
      next(error);
    }
  }

  static async submitModal(req: Request, res: Response, next: NextFunction) {
    try {
      const { interactionId } = validateModalParams.parse(req.params);
      const { values } = validateModalSubmission.parse(req.body);

      const id = await submitModal(
        req.user,
        interactionId,
        values,
        readModalFiles(req),
      );
      res.status(HttpStatusCode.Created).json({ id });
    } catch (error) {
      next(error);
    }
  }
}

import InteractionsController from "@mutualzz/rest/controllers/interactions.controller.ts";
import { attachmentUpload, scanUploads } from "@mutualzz/rest";
import uploadQuotaMiddleware from "@mutualzz/rest/middlewares/uploadQuota.middleware.ts";
import {
  MAX_MODAL_FIELDS,
  MAX_MODAL_FILES,
  modalFileField,
} from "@mutualzz/types";
import { createLimiter, createRouter } from "@mutualzz/util";

const router = createRouter();

const modalFiles = attachmentUpload.fields(
  Array.from({ length: MAX_MODAL_FIELDS }, (_field, index) => ({
    name: modalFileField(index),
    maxCount: MAX_MODAL_FILES,
  })),
);

router.post(
  "/:token/replies",
  createLimiter(10_000, 50),
  InteractionsController.reply,
);
router.patch(
  "/:token/replies/:messageId",
  createLimiter(10_000, 50),
  InteractionsController.editReply,
);
router.delete(
  "/:token/replies/:messageId",
  createLimiter(10_000, 50),
  InteractionsController.deleteReply,
);
router.patch(
  "/:token/message",
  createLimiter(10_000, 50),
  InteractionsController.updateSourceMessage,
);

router.post(
  "/:token/modal",
  createLimiter(10_000, 50),
  InteractionsController.openModal,
);
router.post(
  "/:token/choices",
  createLimiter(10_000, 100),
  InteractionsController.sendChoices,
);
router.post(
  "/modals/:interactionId",
  createLimiter(10_000, 20),
  uploadQuotaMiddleware,
  modalFiles,
  scanUploads,
  InteractionsController.submitModal,
);

export default router;

import type { Request, Response, NextFunction } from "express";
import * as requestsService from "./requests.service";
import * as requestBookingService from "./request-booking";
import * as requestReadsService from "./request-reads";
import * as requestItemsService from "../request-items/request-items.service";
import * as quotesService from "../quotes/quotes.service";
import * as reviewsService from "../reviews/reviews.service";
import * as visitsService from "../visits/visits.service";
import * as requestPhotosService from "../request-photos/request-photos.service";
import { RESCHEDULE_ACTION } from "../visits/visit-rules";
import { REQUEST_ACTOR_ROLE } from "../../constants/request-status";
import { NotFoundError } from "../../constants/errors";
import { requireUser } from "../../middlewares/authenticate";
import type { QueryLocals, ParamsLocals } from "../../middlewares/validate";
import type { PhotoLocals } from "../../middlewares/upload";
import type { RequestPhoto } from "../request-photos/request-photos.model";
import type { Visit } from "../visits/visits.model";
import type { Request as RequestRecord } from "./requests.model";
import { toMessageView } from "../intake/intake.controller";
import type {
  AddFollowUpVisitBody,
  AddRequestPhotosBody,
  CancelRequestBody,
  ChangeRequestedStartBody,
  CreateRequestBody,
  CreateReviewBody,
  ListRequestsQuery,
  ProposeQuoteBody,
  ProposeRescheduleBody,
  RejectRequestBody,
  RequestIdParams,
  ReturnMatchQuery,
  RequestPhotoParams,
  SaveRequestItemsBody,
  VisitIdParams,
} from "./requests.schema";

export async function createRequestHandler(
  req: Request,
  res: Response
): Promise<void> {
  const customer = requireUser(req);
  const body = req.body as CreateRequestBody;
  // Only the search shape has a description (requests.schema.ts).
  const request =
    "description" in body
      ? await requestBookingService.createRequest({
          customerId: customer.id,
          ...body,
        })
      : await requestBookingService.createRequestFromSession({
          customerId: customer.id,
          ...body,
        });
  res.status(201).json({ request });
}

// A visit nested under its request: requestId and providerId are dropped
// because the enclosing request already carries them. proposedBy is the
// proposer's role on the request, not their user id.
function toVisitView(visit: Visit, request: RequestRecord) {
  return {
    id: visit.id,
    status: visit.status,
    scheduledStart: visit.scheduledStart,
    scheduledEnd: visit.scheduledEnd,
    actualStart: visit.actualStart,
    proposedStart: visit.proposedStart,
    proposedBy:
      visit.proposedBy === null
        ? null
        : visit.proposedBy === request.customerId
          ? REQUEST_ACTOR_ROLE.CUSTOMER
          : REQUEST_ACTOR_ROLE.PROVIDER,
  };
}

// The shape of GET /requests/:id, shared by the visit actions.
function toRequestDetailsView({
  request,
  visits,
  hasReview,
}: {
  request: RequestRecord;
  visits: Visit[];
  hasReview: boolean;
}) {
  return {
    request: {
      ...request,
      visits: visits.map((visit) => toVisitView(visit, request)),
      hasReview,
    },
  };
}

export async function listRequestsHandler(
  req: Request,
  res: Response<unknown, QueryLocals<ListRequestsQuery>>
): Promise<void> {
  const user = requireUser(req);
  let items;
  if (res.locals.query.role === REQUEST_ACTOR_ROLE.CUSTOMER) {
    items = await requestReadsService.listRequestsForCustomer(user.id);
  } else {
    items = await requestReadsService.listRequestsForProvider(user.id);
  }
  const requests = items.map(({ request, nextVisit, cancelWindow }) => ({
    ...request,
    nextVisit: nextVisit === null ? null : toVisitView(nextVisit, request),
    cancelWindow,
  }));
  res.status(200).json({ requests });
}

export async function getReturnMatchHandler(
  req: Request,
  res: Response<unknown, QueryLocals<ReturnMatchQuery>>
): Promise<void> {
  const customer = requireUser(req);
  const { providerId, categoryId } = res.locals.query;
  const match = await requestBookingService.findReturnMatch(
    customer.id,
    providerId,
    categoryId
  );
  res.status(200).json({ match });
}

export async function rejectRequestHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const body = req.body as RejectRequestBody;
  const request = await requestsService.rejectRequest(
    res.locals.params.id,
    user.id,
    body === undefined ? null : { reason: body.reason, note: body.note ?? null }
  );
  res.status(200).json({ request });
}

export async function cancelRequestHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { reason, note } = req.body as CancelRequestBody;
  const request = await requestsService.cancelRequest(
    res.locals.params.id,
    user.id,
    reason,
    note ?? null
  );
  res.status(200).json({ request });
}

export async function startRequestHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const request = await requestsService.startRequest(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ request });
}

export async function completeRequestHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const request = await requestsService.completeRequest(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ request });
}

export async function markRequestPaidHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const request = await requestsService.markRequestPaid(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ request });
}

export async function proposeQuoteHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { price, reason } = req.body as ProposeQuoteBody;
  const request = await quotesService.proposeQuote(
    res.locals.params.id,
    user.id,
    price,
    reason ?? null
  );
  res.status(200).json({ request });
}

export async function declineQuoteHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const request = await quotesService.declineQuote(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ request });
}

export async function changeRequestedStartHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { requestedStart } = req.body as ChangeRequestedStartBody;
  const request = await requestsService.changeRequestedStart(
    res.locals.params.id,
    user.id,
    requestedStart
  );
  res.status(200).json({ request });
}

export async function acceptQuoteHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const request = await quotesService.acceptQuote(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ request });
}

export async function getRequestHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { revisionReason, items, cancelWindow, ...details } =
    await requestReadsService.getRequestDetailsForActor(
      res.locals.params.id,
      user.id
    );
  const view = toRequestDetailsView(details);
  res.status(200).json({
    request: { ...view.request, revisionReason, items, cancelWindow },
  });
}

export async function proposeRescheduleHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<VisitIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { start } = req.body as ProposeRescheduleBody;
  const { id, visitId } = res.locals.params;
  const details = await visitsService.proposeReschedule(
    id,
    visitId,
    user.id,
    start
  );
  res.status(200).json(toRequestDetailsView(details));
}

export async function acceptRescheduleHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<VisitIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { id, visitId } = res.locals.params;
  const details = await visitsService.acceptReschedule(id, visitId, user.id);
  res.status(200).json(toRequestDetailsView(details));
}

export async function declineRescheduleHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<VisitIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { id, visitId } = res.locals.params;
  const details = await visitsService.closeReschedule(
    RESCHEDULE_ACTION.DECLINE,
    id,
    visitId,
    user.id
  );
  res.status(200).json(toRequestDetailsView(details));
}

export async function withdrawRescheduleHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<VisitIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { id, visitId } = res.locals.params;
  const details = await visitsService.closeReschedule(
    RESCHEDULE_ACTION.WITHDRAW,
    id,
    visitId,
    user.id
  );
  res.status(200).json(toRequestDetailsView(details));
}

export async function createReviewHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { rating, comment } = req.body as CreateReviewBody;
  const review = await reviewsService.createReview(
    res.locals.params.id,
    user.id,
    { rating, comment }
  );
  res.status(201).json({ review });
}

export async function getIssueCardHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { request, aiStatus, diagnosis, isLate, messages, items } =
    await requestReadsService.getIssueCard(res.locals.params.id, user.id);
  const sessionId = request.intakeSessionId;
  res.status(200).json({
    issueCard: {
      request,
      aiStatus,
      diagnosis,
      isLate,
      messages: sessionId
        ? messages.map((message) => toMessageView(sessionId, message))
        : [],
      items,
    },
  });
}

export async function saveRequestItemsHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { items } = req.body as SaveRequestItemsBody;
  res.status(200).json({
    items: await requestItemsService.saveRequestItems(
      res.locals.params.id,
      user.id,
      items
    ),
  });
}

export async function addFollowUpVisitHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { start, durationMinutes } = req.body as AddFollowUpVisitBody;
  const details = await visitsService.addFollowUpVisit(
    res.locals.params.id,
    user.id,
    start,
    durationMinutes
  );
  res.status(201).json(toRequestDetailsView(details));
}

export async function getRequestTimelineHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const timeline = await requestReadsService.getRequestTimeline(
    res.locals.params.id,
    user.id
  );
  res.status(200).json({ timeline });
}

// Job photos are exposed as the authenticated route that serves them, never
// as the storage path.
export function toRequestPhotoView(requestId: string, photo: RequestPhoto) {
  return {
    id: photo.id,
    kind: photo.kind,
    url: `/requests/${requestId}/photos/${photo.id}`,
    createdAt: photo.createdAt,
  };
}

export async function addRequestPhotosHandler(
  req: Request,
  res: Response<unknown, PhotoLocals & ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const { kind } = req.body as AddRequestPhotosBody;
  const requestId = res.locals.params.id;
  const photos = await requestPhotosService.addRequestPhotos(
    requestId,
    user.id,
    kind,
    res.locals.photos
  );
  res.status(201).json({
    photos: photos.map((photo) => toRequestPhotoView(requestId, photo)),
  });
}

export async function listRequestPhotosHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestIdParams>>
): Promise<void> {
  const user = requireUser(req);
  const requestId = res.locals.params.id;
  const photos = await requestPhotosService.listPhotosForActor(
    requestId,
    user.id
  );
  res.status(200).json({
    photos: photos.map((photo) => toRequestPhotoView(requestId, photo)),
  });
}

export async function getRequestPhotoHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<RequestPhotoParams>>,
  next: NextFunction
): Promise<void> {
  const user = requireUser(req);
  const { id, photoId } = res.locals.params;
  const filePath = await requestPhotosService.getRequestPhotoPath(
    id,
    photoId,
    user.id
  );
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) {
      next(new NotFoundError("Photo not found"));
    }
  });
}

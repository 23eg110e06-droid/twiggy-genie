import { previewOrder } from "@/domain/orders";
import { userRoute } from "@/server/http";

export const POST = userRoute(({ db, user }) => previewOrder(db, user));

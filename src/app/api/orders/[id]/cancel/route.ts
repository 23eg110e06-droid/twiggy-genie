import { cancelOrder } from "@/domain/orders";
import { userRoute } from "@/server/http";

export const POST = userRoute<{ id: string }>(({ db, user, params }) => cancelOrder(db, user, params.id));

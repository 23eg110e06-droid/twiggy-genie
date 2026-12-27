import { trackOrder } from "@/domain/orders";
import { userRoute } from "@/server/http";

export const GET = userRoute<{ id: string }>(({ db, user, params }) => trackOrder(db, user, params.id));

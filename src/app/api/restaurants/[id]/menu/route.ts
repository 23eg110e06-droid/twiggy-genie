import { getMenu } from "@/domain/catalog";
import { userRoute } from "@/server/http";

export const GET = userRoute<{ id: string }>(({ db, user, params }) => getMenu(db, user, params.id));

import { createFileRoute } from "@tanstack/react-router";
import { DetectPage } from "../../../../../../pages/settings-cameras/DetectPage.tsx";

export const Route = createFileRoute("/_authed/_shell/settings/cameras/$id/detect")({
  component: function Detect() {
    const { id } = Route.useParams();
    return <DetectPage id={id} />;
  },
});

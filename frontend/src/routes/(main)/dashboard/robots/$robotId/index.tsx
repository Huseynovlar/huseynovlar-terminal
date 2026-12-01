import { useEffect } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";

export const Route = createFileRoute("/(main)/dashboard/robots/$robotId/")({
  component: function LegacyRobotDetailRedirect() {
    const navigate = useNavigate();
    useEffect(() => {
      void navigate({ to: "/robots", replace: true });
    }, [navigate]);
    return null;
  },
});

import { type ReactNode } from "react";

import { RIGHT_PANEL_SHEET_CLASS_NAME } from "../rightPanelLayout";
import { Drawer, DrawerPopup } from "./ui/drawer";

export function RightPanelSheet(props: {
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer
      side="right"
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
    >
      <DrawerPopup
        side="right"
        showCloseButton={false}
        showHandle={false}
        className={RIGHT_PANEL_SHEET_CLASS_NAME}
      >
        {props.children}
      </DrawerPopup>
    </Drawer>
  );
}

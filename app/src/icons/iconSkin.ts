import { createContext, useContext } from "react";
import { DEFAULT_THEME } from "@/types/actions";

export const IconSkinContext = createContext(DEFAULT_THEME.iconSkin);
export const useIconSkin = () => useContext(IconSkinContext);

import type { Metadata } from "next";
import { DrawAdminPage } from "@/components/admin/draw/DrawAdminPage";
import { copy } from "@/copy";

export const metadata: Metadata = {
  title: `${copy.admin.draw.title} · ${copy.shopName}`,
};

// 感恩节抽奖 admin (D196–D198); client-side, reads /api/admin/draw*.
export default function AdminDrawPage() {
  return <DrawAdminPage />;
}

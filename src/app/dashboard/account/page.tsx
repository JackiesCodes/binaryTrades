import { redirect } from "next/navigation";

/** The Account page became Settings (Profile, Sign-in & devices, Privacy & account). */
export default function AccountPage() {
  redirect("/dashboard/settings");
}

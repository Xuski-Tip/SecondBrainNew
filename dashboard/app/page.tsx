import { Suspense } from "react";
import Assistant from "@/components/Assistant";

// Главная — ассистент: новый вопрос или диалог, выбранный в адресе (?chat=…).
export default function HomePage() {
  return (
    <Suspense fallback={null}>
      <Assistant />
    </Suspense>
  );
}

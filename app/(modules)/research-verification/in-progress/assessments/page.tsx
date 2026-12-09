import { Assessments } from "@/app/components/research-workflow/assessments";

export const metadata = { title: "In Progress Assessments" };

export default function InProgressAssessmentsPage() {
  return <Assessments inProgress />;
}

import { disableTool } from "eve/tools";

// One review is one session. Child sessions are billed outside the parent's
// event stream, and a background child can outlive the review.
export default disableTool();

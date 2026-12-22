import { Link } from "react-router";
import Icon from "./Icon";

export default function Brand() {
  return (
    <Link className="brand" to="/">
      <span className="brand-mark"><Icon name="pulse" /></span>
      <span>API Monitoring<span className="brand-secondary">Platform</span></span>
    </Link>
  );
}

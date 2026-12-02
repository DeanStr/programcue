from pathlib import Path

from .forward_audit_contract import validate_audit_contract_forward_migration
from .forward_assistant_retained_reports import (
    validate_assistant_retained_reports_forward_migration,
)
from .forward_reminder_audit_redaction import validate_reminder_audit_redaction
from .forward_decision_draft_preview_contract import (
    validate_decision_draft_preview_contract_forward_migration,
)
from .forward_decision_draft_session_format import (
    validate_decision_draft_session_format_forward_migration,
)
from .forward_evaluation_verification_generation import (
    validate_evaluation_verification_generation_forward_migration,
)
from .forward_contextual_revision_evidence import (
    validate_contextual_revision_evidence_forward_migration,
)
from .forward_configurable_review_recommendations import (
    validate_configurable_review_recommendations_forward_migration,
)

from .forward_advisory_content_and_itinerary_privacy import (
    validate_advisory_content_and_itinerary_privacy_forward_migration,
)
from .forward_approved_publication_boundary import (
    validate_approved_publication_boundary_forward_migration,
)
from .forward_canonical_demo_dates import validate_canonical_demo_dates_forward_migration
from .forward_published_content_approval import (
    validate_published_content_approval_forward_migration,
)
from .forward_participant_operations_depth import (
    validate_participant_operations_depth_forward_migration,
)
from .forward_reviewer_ai_hardening import (
    validate_reviewer_ai_hardening_forward_migration,
)
from .forward_review_and_notification_evidence import (
    validate_review_and_notification_evidence_forward_migration,
)
from .forward_resource_confirmed_speaker_audience import (
    validate_resource_confirmed_speaker_audience_forward_migration,
)
from .forward_snapshot_visibility_publication_boundary import (
    validate_snapshot_visibility_publication_boundary_forward_migration,
)
from .forward_session_participation import validate_session_participation_forward_migration
from .forward_session_participation_decisions import (
    validate_session_participation_decisions_forward_migration,
)
from .forward_schedule_review_links import (
    validate_schedule_review_links_forward_migration,
)
from .forward_speaker_profile_depth import validate_speaker_profile_depth_forward_migration
from .forward_speaker_workflow import validate_speaker_workflow_forward_migration
from .forward_sponsor_retention import validate_sponsor_retention_forward_migration
from .forward_task_instance_configuration_snapshot import (
    validate_task_instance_configuration_snapshot_forward_migration,
)
from .forward_workers_ai_deepseek import (
    validate_workers_ai_deepseek_forward_migration,
)


def validate_forward_migrations(root: Path) -> None:
    validate_session_participation_forward_migration(root)
    validate_speaker_workflow_forward_migration(root)
    validate_published_content_approval_forward_migration(root)
    validate_advisory_content_and_itinerary_privacy_forward_migration(root)
    validate_approved_publication_boundary_forward_migration(root)
    validate_speaker_profile_depth_forward_migration(root)
    validate_canonical_demo_dates_forward_migration(root)
    validate_workers_ai_deepseek_forward_migration(root)
    validate_audit_contract_forward_migration(root)
    validate_contextual_revision_evidence_forward_migration(root)
    validate_decision_draft_preview_contract_forward_migration(root)
    validate_decision_draft_session_format_forward_migration(root)
    validate_reviewer_ai_hardening_forward_migration(root)
    validate_review_and_notification_evidence_forward_migration(root)
    validate_snapshot_visibility_publication_boundary_forward_migration(root)
    validate_resource_confirmed_speaker_audience_forward_migration(root)
    validate_evaluation_verification_generation_forward_migration(root)
    validate_configurable_review_recommendations_forward_migration(root)
    validate_task_instance_configuration_snapshot_forward_migration(root)
    validate_session_participation_decisions_forward_migration(root)
    validate_schedule_review_links_forward_migration(root)
    validate_participant_operations_depth_forward_migration(root)
    validate_sponsor_retention_forward_migration(root)
    validate_assistant_retained_reports_forward_migration(root)
    validate_reminder_audit_redaction(root)

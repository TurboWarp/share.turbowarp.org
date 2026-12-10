const markDismissed = (selector, value, disableButtons) => {
  for (const el of document.querySelectorAll(selector)) {
    if (el.dataset.projectId === value || el.dataset.reportId === value) {
      el.classList.add('dismissed');
      if (disableButtons) {
        for (const button of el.querySelectorAll('button')) {
          button.disabled = true;
        }
      }
    }
  }
};

document.addEventListener('click', async (e) => {
  const dismissButton = e.target.closest('.dismiss-report');
  const ignoreButton = e.target.closest('.ignore-reports');
  const deleteButton = e.target.closest('.delete-project');
  if (!dismissButton && !ignoreButton && !deleteButton) {
    return;
  }

  try {
    if (dismissButton) {
      const reportId = dismissButton.dataset.reportId;
      await fetchWithErrorHandling(`api/reports/${encodeURIComponent(reportId)}/dismiss`, {
        method: 'PUT'
      });
      markDismissed('.admin-report', reportId);
    } else if (ignoreButton) {
      if (!confirm('Dismiss all reports for this project and ignore any future reports?')) {
        return;
      }
      const projectId = ignoreButton.dataset.projectId;
      await fetchWithErrorHandling(`api/projects/${encodeURIComponent(projectId)}/ignore-reports`, {
        method: 'PUT'
      });
      markDismissed('.admin-report', projectId);
      ignoreButton.disabled = true;
    } else {
      if (!confirm('Delete this project? THIS CANNOT BE UNDONE.')) {
        return;
      }
      const projectId = deleteButton.dataset.projectId;
      await fetchWithErrorHandling(`api/projects/${encodeURIComponent(projectId)}`, {
        method: 'DELETE'
      });
      // Deleting a project also deletes all of its reports
      markDismissed('.admin-item', projectId, true);
      markDismissed('.admin-report', projectId, true);
    }
  } catch (err) {
    alert(err);
  }
});

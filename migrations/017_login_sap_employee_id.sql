-- S4.3: Add sap_employee_id to login table.
-- Maps a telecaller's dashboard username → SAP B1 DataOwnershipfield (EmployeeID).
-- Required by the sapIngest processor to query opportunities per employee.
-- Fill in values for each telecaller via:
--   UPDATE login SET sap_employee_id = <empId> WHERE username = '<username>';

ALTER TABLE login
  ADD COLUMN sap_employee_id INT NULL COMMENT 'SAP B1 EmployeeID (DataOwnershipfield)';

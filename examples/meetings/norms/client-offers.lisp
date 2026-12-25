(norm client-offers
  :description "The client sends request-propose with a topic and candidate meeting times in one message to the server. The server confirms one offered time or rejects all. Only after rejection may the client send request-propose-alternatives with the topic and revised times. Either may cancel a pending request without giving a reason. To cancel a confirmed meeting, use the cancel-meeting norm. To move one, use the reschedule-meeting norm.")

(message request-propose
  :sender client
  (field topic :type string :min-length 1
    :description "The meeting subject. Its duration and a broad timeframe such as next week are allowed; candidate times belong in options.")
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (effect
    (start-instance)
    (set offered ?options)))

(message request-propose-alternatives
  :sender client
  (field topic :type string :min-length 1
    :description "The meeting subject. Its duration and a broad timeframe such as next week are allowed; candidate times belong in options.")
  (field options :type list :min-items 1 :max-items 3 :format date-time)
  (field length :type string :format duration)
  (precondition alternatives-due)
  (effect
    (clear alternatives-due)
    (set offered ?options)))

(message reject-proposal
  :sender server
  (precondition offered)
  (effect
    (clear offered)
    (set alternatives-due)))

(message confirm
  :sender server
  (field slot :type string :format date-time)
  (precondition (member ?slot offered))
  (effect
    (end-instance)))

(message cancel
  :sender either
  (effect
    (end-instance)))
